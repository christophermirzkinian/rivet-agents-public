#!/usr/bin/env node
// PreToolUse(Bash): the hard lines. A few commands do damage nobody can undo, or go past a rule the repo relies on, and
// have no legitimate use from a chat: a merge past your own gate, a kill by name pattern, a docker volume or system
// prune. Unlike the other hooks here this one may deny. RIVET_HARD_LINES (off | shadow | deny, default shadow) sets how:
// shadow only says what it would deny and logs it. It is read from the hook's own environment, so a
// `RIVET_HARD_LINES=off` inside the command changes nothing. RIVET_MERGE_GATE names the command your merges go through.
// Text work only: no network, and anything wrong with the hook itself means it says nothing (advisory()).
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { advisory, emit, readStdin } from "./lib.mjs";

const MODES = new Set(["off", "shadow", "deny"]);
const BODY_FILE_MAX = 64 * 1024;
const CHAT_NAME = /^(?!\.+$)[A-Za-z0-9._-]{1,100}$/;
// Words that only wrap the command after them, with the options of theirs that take a value.
const WRAPPERS = new Map([
  ["sudo", /^-[ugCDhpRrtTU]$/], ["command", null], ["exec", /^-a$/], ["nohup", null], ["time", null], ["nice", /^-n$/],
  // A cluster ending in a letter that takes a value takes the next word (`env -iu FOO`, `xargs -0I CMD`), as does
  // xargs's BSD `-S replsize` and a GNU long option that needs a value, or any prefix of one (`--max-args 1`).
  ["env", /^-[^-uCS]*[uCS]$/], ["caffeinate", /^-[tw]$/], ["timeout", /^-[sk]$/], ["stdbuf", null],
  ["xargs", { test: (flag) => /^-[0oprtx]*[ILnPsdEaJRS]$/.test(flag) || (/^--[a-z-]+$/.test(flag) && XARGS_VALUES.some((o) => o.startsWith(flag.slice(2)))) }],
]);
const XARGS_VALUES = ["arg-file", "delimiter", "max-args", "max-chars", "max-procs", "process-slot-var"];
// env's `-S` string in `flag` (`-S`, `-S…`, in a cluster `-iS…`, `--split-string[=…]` or a prefix such as `--split`):
// { value, used }, `used` the words it takes; else null. In a cluster a `-u` or `-C` before the S takes the rest.
function splitString(flag, next) {
  const long = /^--([a-z-]+)(=[\s\S]*)?$/.exec(flag);
  if (long) return !"split-string".startsWith(long[1]) ? null : long[2] !== undefined ? { value: long[2].slice(1), used: 1 } : { value: next ?? "", used: 2 };
  const short = /^-[^-uCS]*S([\s\S]*)$/.exec(flag);
  return !short ? null : short[1] ? { value: short[1], used: 1 } : { value: next ?? "", used: 2 };
}
// env(1)'s `-S` string as the words it runs: blanks split, `'…'` and `"…"` quote (in `'…'` only `\\` and `\'`
// escape), a backslash escapes (`\_` is a blank, `\c` ends the string), a `#` starting a word ends it, and a
// `${VAR}` stays as written, a built word.
function envWords(value) {
  const out = [];
  let word = null;
  let quote = ""; // the quote open at p, if any
  for (let p = 0; p < value.length; p += 1) {
    const ch = value[p];
    if (!quote && /\s/.test(ch)) {
      if (word !== null) out.push(word);
      word = null;
    } else if (!quote && word === null && ch === "#") break;
    else if (quote && ch === quote) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) {
      quote = ch;
      word ??= "";
    } else if (ch === "\\" && p + 1 < value.length && (quote !== "'" || "\\'".includes(value[p + 1]))) {
      const esc = value[(p += 1)];
      if (esc === "c") {
        if (word !== null) out.push(word);
        return out;
      }
      if (esc === "_" && !quote) {
        // Outside quotes `\_` parts two words, as a blank does (`killall\_node`); inside `"…"` it is a space.
        if (word !== null) out.push(word);
        word = null;
      } else word = (word ?? "") + (esc === "_" ? " " : ({ n: "\n", t: "\t", r: "\r", f: "\f", v: "\v" })[esc] ?? esc);
    } else word = (word ?? "") + ch;
  }
  if (word !== null) out.push(word);
  return out;
}
// The replace string an xargs flag sets (`-I tok`, `-Itok`, BSD `-J tok`, GNU `-i[tok]` and `--replace[=tok]`, both
// `{}` by default), after any flags that take no value (`-0I tok`); else null.
function replaceToken(flag, next) {
  const long = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(flag);
  if (long) return "replace".startsWith(long[1]) ? long[2] || "{}" : null; // GNU takes a prefix (`--repl=CMD`)
  const short = /^-[0oprtx]*([IJi])([\s\S]*)$/.exec(flag);
  return !short ? null : short[2] || (short[1] === "i" ? "{}" : next || null);
}
// Shell words that start or end a compound command; the command after them still runs.
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "case", "esac", "{", "}", "!", "function"]);
// Words that may come before a command's own name: reserved words, and the `time` keyword with its `-p`.
const LEADING = new Set([...RESERVED, "time", "-p"]);
const ASSIGN = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/; // `a=1`, `a+=1`, and an array element's `a[0]=1` or `m[$k]+=1`
// The words before a command's name: reserved words, assignments, wrappers (`env`, `nohup`, `xargs`) and their options.
const wrapper = (w) => WRAPPERS.has(basename(w).toLowerCase());
const beforeName = (w) => LEADING.has(w) || ASSIGN.test(w) || wrapper(w) || w.startsWith("-");
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
// Where a command substitution stood inside a word, and one whose output came from a pgrep by pattern.
const SUB = "\u0000";
const PGREP = "\u0001";
// A word built as the line runs: a placeholder (find's `{}`, fd's `{/}`, `{.}`…), a parameter, a substitution.
const builtName = (word) => /[{}$`]/.test(word) || word.includes(SUB) || word.includes(PGREP);
// Nesting past this (`eval eval …`, `$($(…))`), or more text read than this once nested copies are counted, is not
// something a chat writes; the hook refuses to guess at it.
const MAX_DEPTH = 24;
const MAX_READ = 1_000_000;
const PARSE_BUDGET_MS = 2000;
const HOOK_STARTED = Date.now();
const CPU_STARTED = process.cpuUsage();
// The hook has 5 seconds (.claude/settings.json), and one that times out says nothing. A line's cost is judged by
// the hook's own processor time (spent()); this is the clock limit behind it for the reads of the line itself: the
// kill read, the rules after the parse (breaches()' own loop and merge text, the nudges) and, READ_MARGIN_MS before
// it, the parse and the home walk. A test may only bring this one nearer (a loaded machine), never move it out.
const WALL_CEILING_MS = 3_500;
const WALL_SKEW_MS = process.env.RIVET_HARD_LINES_TEST === "1" ? Math.max(0, Number(process.env.RIVET_HARD_LINES_TEST_WALL_SKEW_MS) || 0) : 0;
const WALL_STOP = HOOK_STARTED + WALL_CEILING_MS - WALL_SKEW_MS;
// The parse and the home walk stop this long before the ceiling: the rules after them need the time to answer inside the 5 seconds on a busy machine.
const READ_MARGIN_MS = 500;
// A line longer than this stops LONG_READ_MARGIN_MS before the ceiling instead: the rules after its read take time in step with its length, and a line a busy machine holds up is far shorter (a heredoc brief is under 16 KB).
const LONG_LINE_CHARS = 16_000;
const LONG_READ_MARGIN_MS = 1_500;
let readStop = WALL_STOP - READ_MARGIN_MS; // main() brings it nearer for a long line
class TooDeep extends Error {}
class TooLong extends TooDeep {} // out of time, not too nested: the same unread line, with its own reason
let timedOut = false; // the last read() ended on TooLong
let readLeft = MAX_READ;
const ARITH_LOOK = 1_000_000;
let arithLeft = ARITH_LOOK; // arithCloses()'s look-ahead left in this read
let inputs = []; // parse()'s here-strings and heredoc bodies, read by mergeUnresolved()
let fed = []; // who reads each of `inputs`: a record, a group's range of records, or null
let ran = false; // parse() met text that runs as code: `<(…)`, a shell's, eval's or group's script
let bareWrapper = false; // parse() met a wrapper left with no command words (`env -S '…'`), or a heredoc opened in backticks: what it runs is not read
let bareLeads = []; // the words of each command parse() met with no program word (`env -Q`), read by xargs-name
let ansiRaw = []; // each `$'…'` string parse() decoded, as written, read by xargs-name
let liveTokens = []; // the replace strings of each xargs whose command is being read, read by a finder's words
let lookup = false; // parse() met a `command -v` or `-V`, which makes no record
let grouped = false; // parse() met a `( … )` or `{ …; }` group at any depth: its input reaches every command in it
// What else parse() met that typesOnlyNotes() holds a line to: a comment, a `$(…)` or backticks, how many
// redirections at any depth (each command's own are its record's `redirects`), and a compound's keyword or `!` typed
// bare where a command starts: each command read from there on may be skipped (its record's `skippable`, with an
// `&&` or `||` before it in its own list). `joined`: the line holds a backslash and a newline outside every quoted
// heredoc body (read()), which bash joins before it reads an operator or a keyword (`false &\<newline>& cat …`).
let form = { comment: false, sub: false, redirects: 0, skip: false, joined: false };
const SKIPS = new Set(["if", "then", "else", "elif", "fi", "case", "esac", "while", "until", "for", "do", "done", "select", "!"]);
let readsIn = false; // parse() met a redirect onto stdin other than a heredoc or here-string (`< f`, `<> f`, `<&3`, `0>&3`)
let looseIn = false; // parse() met such a redirect that no command of its own takes (`{ …; } < f`, `done < f`)
let pipeAt = Infinity; // how many records parse() had when it met its first `|` (any depth: a nested one counts low)
let defines = false; // parse() met a function definition (`cat() …`, `function cat …`): its body runs where it is called
let literal = []; // where parse()'s quoted heredoc bodies (`<<'EOF'`) stand, `{ src, start, end }`: bash expands nothing in them
let writes = []; // parse()'s output redirection targets (`> f`, `>> f`, `&> f`, `<> f`, `>& f`), never `>&2`
let writeSpans = []; // where the plain ones stand, { src, start, end }: a path of letters, digits, `/`, `.`, `_`, `-` as typed
// How many commands parse() has read with a built word (`{}`, `$1`, `$(…)`) before their name: in a wrapper's value
// (`env -S {} node`) or an assignment. Inside a finder's action that word may become the program.
let builtPrefixes = 0;
// parse() past PARSE_BUDGET_MS of this throws TooLong: the hook has 5 seconds, and a timeout says nothing. One budget
// for the whole run, every read of the line in it (a skill doc's line is read as written and with the doc's path out,
// and nameRecords() reads again): a fresh one per read could add up past the timeout. The budget is the hook's own
// processor time, in ms since it loaded: on a busy machine the clock runs out on a line that costs little (14 Dec).
// The clock still ends every read at readStop, where this is Infinity. The processor time is a system call, so it
// is read at most once for each millisecond of the clock.
let spentAt = HOOK_STARTED;
let spentMs = 0;
function spent() {
  const now = Date.now();
  if (now > readStop) return Infinity;
  if (now !== spentAt) {
    const { user, system } = process.cpuUsage(CPU_STARTED);
    spentMs = (user + system) / 1000;
    spentAt = now;
  }
  return spentMs;
}
// parse() is reading names for glob-name only (nameRecords()): it keeps an unquoted `${…}` whole, reads `#` and `<<` in
// arithmetic as bash does, and case patterns. Every other rule reads the line with it off, as before, except that `$$`
// is read from the left for all (its `'` or `"` opens no `$'…'`, so a command after it is still read).
let names = false;
let opaque = false; // the names read met a ksh `${ cmd;}`, whose commands it does not take apart
let split = false; // the names read met an env `-S` string holding a glob character
// The names read also follows the line's statements, the parts a `;`, a newline, `&&` or `||` ends outside every
// compound command, group, case and substitution: `stmt` counts them (each record keeps its own), `nest` is how many
// compound commands are open (`lost` once it went below none), `async` says a `&` left a job running beside the
// rest, `again` that a `while`, `until` or `repeat` opens a command anywhere on the line, a nested script's too, and
// `wrote` holds each output redirection's target with its statement. `fed` holds each statement a pipe runs on
// into (`… |<newline>sh`), `unnamed` says a command ran a program and left no record (endCommand(), below), and
// `doubled` that a `((` stands outside quotes anywhere but straight after a `$`.
const COMPOUND_OPENS = new Set(["if", "while", "until", "for", "select", "{"]);
const COMPOUND_CLOSES = new Set(["fi", "done", "}"]);
let flow = { stmt: 0, nest: 0, lost: false, async: false, again: false, wrote: [], fed: [], unnamed: false, doubled: false };
let ticks = 0;
// ANSI-C quoting, `$'…'`: the escapes bash decodes.
const ANSI_C = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };

/**
 * The simple commands a Bash command line runs, nested ones included: `$(…)` and backticks (inside double quotes and
 * unquoted heredocs too), `<(…)`, `bash -c '…'`, `eval`, and a heredoc or here-string fed to a shell; `$'…'` is
 * decoded and a `case` pattern's `)` ends no substitution. Each is
 * { words, assigns, wrappers, from }: words unquoted with leading assignments, reserved words and wrappers removed,
 * `from` the command piping into it. A quoted argument stays one word, so a commit message, a PR body or a grep
 * pattern is never read as a command; a heredoc fed to anything but a shell is data. Every here-string, as bash
 * decodes it, and every heredoc body (an unquoted one's line continuations joined) also goes to `inputs`, whoever
 * reads it, a subshell `( … ) <<< …` included.
 */
function parse(src, asText = false, depth = 0) {
  if (depth > MAX_DEPTH || (readLeft -= src.length + 1) < 0) throw new TooDeep();
  if (spent() > PARSE_BUDGET_MS) throw new TooLong();
  if (!asText && depth > 0) ran = true; // a shell's, eval's or group's script
  const top = names && depth === 0; // the line itself, read for names: its statements are counted
  if (top) flow = { stmt: 0, nest: 0, lost: false, async: false, again: false, wrote: [], fed: [], unnamed: false, doubled: false };
  const found = [];
  let i = 0;
  const nested = (text, asData = false) => {
    for (const record of parse(text, asData, depth + 1)) found.push(record);
  };

  let backticks = 0; // how many backtick substitutions the reader is inside, at any depth (`\`echo $(…)\``)
  let arith = false; // the list being read is a `$((…))`'s: its own records are loose (a `$(…)` in it is not)
  // The `((` at `at` closes as `))`, two parens side by side: only then do bash and zsh read arithmetic. Otherwise
  // (`((cmd) )`, `$((cmd) )`) they read a subshell or a substitution, whose commands run. Quotes are skipped; any
  // doubt reads as no arithmetic, so its records keep every rule. The look-ahead has its own budget per read
  // (ARITH_LOOK characters): nested `((((…` would otherwise scan quadratically past the hook's 5 seconds. Once it is
  // spent, every `((` reads as no arithmetic, as main reads it.
  const arithCloses = (at) => {
    let open = 0;
    for (let j = at; j < src.length; j += 1) {
      if ((arithLeft -= 1) < 0) return false;
      const ch = src[j];
      if (ch === "\\") j += 1;
      else if (ch === "'" || ch === '"' || ch === "`") return false;
      else if (ch === "(") open += 1;
      else if (ch === ")" && (open -= 1) === 1) return src[j + 1] === ")";
    }
    return false;
  };
  const substitution = (stop) => {
    const before = found.length;
    if ((depth += 1) > MAX_DEPTH) throw new TooDeep();
    form.sub = true;
    const start = i;
    if (stop === "`") backticks += 1;
    const outer = arith;
    arith = stop === ")" && src[i] === "(" && arithCloses(i - 1);
    list(stop);
    arith = outer;
    if (stop === "`") backticks -= 1;
    // Bash ends backticks at the first backtick, quotes and heredocs aside, and strips a level of backslashes in them
    // before it reads them (`\\\<<'EOF'` is a heredoc there): unless the read closed at that backtick with no
    // backslash before it, what bash runs is not what was read.
    const tick = stop === "`" ? src.indexOf("`", start) : 0;
    if (stop === "`" && (tick < 0 || i !== tick + 1 || src.slice(start, tick).includes("\\"))) bareWrapper = true;
    depth -= 1;
    return found.slice(before).some(namesByPattern) ? PGREP : SUB;
  };

  function doubleQuoted(close) {
    let text = "";
    while (i < src.length && src[i] !== close) {
      if (src[i] === "\\" && i + 1 < src.length) {
        text += "$`\"\\\n".includes(src[i + 1]) ? (src[i + 1] === "\n" ? "" : src[i + 1]) : src.slice(i, i + 2);
        i += 2;
      } else if (src[i] === "$" && src[i + 1] === "(") {
        i += 2;
        text += substitution(")");
      } else if (src[i] === "`") {
        i += 1;
        text += substitution("`");
      } else text += src[i++];
    }
    i += 1;
    return text;
  }

  // bash cuts the string at a decoded NUL: `$'pkill\0x'` runs pkill. `\u` takes at most 4 hex digits, `\U` 8.
  function ansiC() {
    const start = i;
    let text = "";
    while (i < src.length && src[i] !== "'") {
      if (src[i] !== "\\") {
        text += src[i++];
        continue;
      }
      const esc = src[i + 1] ?? "";
      const code = esc === "x" ? src.slice(i + 2).match(/^[0-9a-fA-F]{1,2}/) : esc === "u" ? src.slice(i + 2).match(/^[0-9a-fA-F]{1,4}/) : esc === "U" ? src.slice(i + 2).match(/^[0-9a-fA-F]{1,8}/) : /[0-7]/.test(esc) ? src.slice(i + 1).match(/^[0-7]{1,3}/) : null;
      if (code) {
        text += String.fromCodePoint(Math.min(parseInt(code[0], /[0-7]/.test(esc) ? 8 : 16), 0x10ffff));
        i += 1 + (/[0-7]/.test(esc) ? 0 : 1) + code[0].length;
      } else {
        text += ANSI_C[esc] ?? `\\${esc}`;
        i += 2;
      }
    }
    ansiRaw.push(src.slice(start, i));
    i += 1;
    return text.includes("\0") ? text.slice(0, text.indexOf("\0")) : text;
  }

  function command(raw, from, spans = [], typed = []) {
    const assigns = [];
    const assignAt = new Set(); // where each assignment stands in `raw`
    const wrappers = [];
    const tokens = new Set(); // xargs's replace strings: the input fills them in wherever they stand
    let afterXargs = -1; // where the words the first xargs runs start in `raw`
    const own = new Set(); // where a later xargs's own replace-string flag and value stand: not the input's words
    const unread = []; // env -S strings as written, before envWords decodes them (xargs fills them in first)
    const recordAt = found.length;
    const bareAt = bareLeads.length;
    const ansiAt = ansiRaw.length; // this command's own words are decoded already: only scripts read inside it follow
    // The words before `end` as xargs-name reads them, left for an outer xargs's check when no record is made.
    const leadOf = (end) => raw.slice(0, end).map((word, p) => ({ word, at: p, assign: assignAt.has(p), literal: (RESERVED.has(word) && typed[p] === true) || own.has(p) })).concat(unread.flatMap((string) => string.words.map((word) => ({ word, at: string.at, assign: true }))));
    // Only a wrapper's own words count, not an assignment (`f=$1; wc -l "$f"`): a built one may become the program.
    // A flag's value may be missing (`env -u`, `timeout`), so the scan stops at the end of `raw`.
    const builtPrefix = (end) => {
      for (let p = 0; p < Math.min(end, raw.length); p += 1) {
        if (!RESERVED.has(raw[p]) && !assignAt.has(p) && builtName(raw[p])) {
          builtPrefixes += 1;
          return;
        }
      }
    };
    let k = 0; // an index, not slices: `env env env …` stays linear
    while (k < raw.length) {
      const first = raw[k];
      const name = basename(first).toLowerCase(); // a case-blind file system: `/usr/bin/ENV` is env
      if (RESERVED.has(first)) k += 1;
      else if (names ? ASSIGN.test(first) : /^[A-Za-z_]\w*\+?=/.test(first)) {
        assigns.push(first);
        assignAt.add(k);
        k += 1;
      } else if (WRAPPERS.has(name)) {
        if (name === "command" && /^-[vV]$/.test(raw[k + 1] ?? "")) {
          lookup = true; // a lookup, not a run, but what it prints may be written
          // After a wrapper, an assignment or a path the words before it may run something (`env -S '…' command -v x`).
          if (wrappers.length || assigns.length || first !== "command") bareWrapper = true;
          builtPrefix(k); // `env -S '{}' command -v node` runs the path found
          // The words before it still go to xargs-name (`xargs -I Q env -Q command -v x`, input `S/usr/bin/killall
          // node`): a command with its own replace strings makes a record with no program word, as `env -Q` does,
          // and one read inside an outer xargs's (`sh -c 'env -Q command -v x'`) leaves them for that check. The
          // lookup's own two words count too: xargs may fill them in first (`xargs -I v command -v killall node` with
          // input `p` runs `command -p killall node`).
          if (!tokens.size) {
            bareLeads.push(leadOf(k + 2));
            return null;
          }
          raw = raw.slice(0, k + 2);
          k += 2;
          break;
        }
        const takesValue = WRAPPERS.get(name);
        wrappers.push(name);
        k += 1;
        while (/^-/.test(raw[k] ?? "")) {
          const flag = raw[k];
          if (name === "xargs") {
            const token = replaceToken(flag, raw[k + 1]);
            if (token && afterXargs >= 0) {
              // Skipped only when nothing before fills it in: the first xargs may rewrite the flag itself
              // (`xargs -I I xargs -I killall node` with input `t` runs `xargs -t killall node`).
              // The earlier tokens are read in place, under the parse deadline (`xargs -Ib1 … -Ib60000 xargs -IZ -IZ …`).
              const plain = (word) => {
                if (builtName(word.replaceAll("{}", ""))) return false;
                for (const held of tokens) {
                  if (spent() > PARSE_BUDGET_MS) throw new TooLong();
                  if (word.includes(held)) return false;
                }
                return true;
              };
              if (plain(flag)) {
                const valued = /^-[0oprtx]*[IJ]$/.test(flag);
                if (!valued || plain(raw[k + 1] ?? "")) {
                  own.add(k);
                  if (valued) own.add(k + 1);
                }
              }
            }
            if (token) tokens.add(token);
          }
          // env's `-S '…'` is a command line of its own: its words are read in the flag's place, as env runs
          // them, so every rule sees the program (`env -S 'killall node'`). A glob in it is glob-name's.
          const string = name === "env" ? splitString(flag, raw[k + 1]) : null;
          if (string) {
            if (names) {
              // A `${…}` in it is read as in a name (literalName): `${X}` is no glob, `${X:-k?llall}` is.
              const plain = literalName(string.value);
              if (/[*?[(]/.test(plain) || /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(plain)) split = true;
            }
            if (spent() > PARSE_BUDGET_MS) throw new TooLong();
            const read = envWords(string.value);
            const after = k + string.used;
            unread.push({ at: k, words: raw.slice(k, after) });
            // Each rule that read the string as unread before still does: the line stays bare.
            bareWrapper = true;
            spans = raw.slice(0, k).map((_, p) => spans[p] ?? null).concat(read.map(() => null), raw.slice(after).map((_, p) => spans[after + p] ?? null));
            typed = raw.slice(0, k).map((_, p) => typed[p] === true).concat(read.map(() => false), raw.slice(after).map((_, p) => typed[after + p] === true));
            raw =raw.slice(0, k).concat(read, raw.slice(after));
            continue; // the string's own flags (`env -S '-i node'`) are env's next flags
          }
          k += takesValue?.test(flag) ? 2 : 1;
          if (flag === "--") break;
        }
        if (name === "timeout") k += 1; // its duration
        if (name === "xargs" && afterXargs < 0) afterXargs = k; // a later xargs's words may still hold the input
      } else break;
    }
    const words = raw.slice(k);
    builtPrefix(k);
    // xargs fills its replace string in as written, before a shell or env's `-S` reads the words, so one a read can
    // change (a quote, a blank, `#`, `\`, `$`, `;`) is never matched in a name read afterwards: xargs-name refuses it.
    const oddToken = [...tokens].some((token) => /[^\w{}%@+,.:/=-]/.test(token));
    // With no program word a replace string may still stand in a wrapper's flag (`xargs -I Q env -Q`, input
    // `S/usr/bin/killall node`): a command with its own makes a record, and one read inside an outer xargs's
    // (`xargs -I Q sh -c 'env -Q'`) leaves its words for that xargs's check. So does a reserved word alone, which a
    // newline ends (`xargs -I else sh -c 'if true; then :; else` and a newline before `node; fi'`).
    if (!words.length && !assigns.length && !oddToken && !tokens.size) {
      if (wrappers.length) bareWrapper = true;
      if (k) bareLeads.push(leadOf(k));
      return null;
    }
    // `path`: the command name as written, before basename() (`/tmp/x/grep` is not grep).
    // `spans`: beside each word, where it stands in `src` when it is one whole quoted string (`'…'` or `"…"`), else null.
    // `lead`: the words before the name as written (wrappers, their flags, assignments, env -S strings undecoded),
    // read by xargs-name for a command read inside one (`xargs -I Q sh -c 'env -Q node'`).
    // A reserved word is one xargs may fill in too (`xargs -I fi fi node`; `xargs -I else sh -c '… else node; fi'`):
    // kept, and read only for a replace string, as `{` and `}` build nothing. Only one typed bare is `literal`
    // (`typed`: beside each word, whether it stands in `src` just as it reads): in quotes or escaped it is a
    // program's name (`'then' grep`, `\do grep`, `d''o grep`), and so is every word of a finder's action.
    const lead = [];
    for (let p = 0; p < k; p += 1) if (!own.has(p)) lead.push({ word: raw[p], at: p, assign: assignAt.has(p), literal: RESERVED.has(raw[p]) && typed[p] === true });
    for (const string of unread) for (const word of string.words) lead.push({ word, at: string.at, assign: true });
    // `owned`: the own-flag words left out of `lead`, judged here against this call's tokens only; a command read
    // inside an outer xargs's (`xargs -I I sh -c 'xargs xargs -I killall node'`) checks them against its own.
    const owned = [...own].map((p) => raw[p]);
    const record = { words: words.length ? [basename(words[0]).toLowerCase(), ...words.slice(1)] : [], assigns, wrappers, from, path: words[0] ?? "", spans: spans.slice(k), typed: typed.slice(k), lead, owned };
    if (names) record.stmt = flow.stmt;
    found.push(record);
    const [head, ...args] = record.words;
    // find's (gfind's, bfs's) `-exec`, `-execdir`, `-ok` and `-okdir`, and fd's `-x`/`--exec` and `-X`/`--exec-batch`,
    // run the words after them, up to a `;` (for find also a `+` right after `{}`) or the end, as a command of their
    // own: each is read as one (`actions`), the finder and the wrappers before it as its wrappers, so every rule that
    // matches a command by name, the nested-shell read and a heredoc or here-string fed to the finder see it.
    // Every action word starts one, even one that may be another test's operand (`-name -exec -o -exec killall …`):
    // reading too much only adds a record. Each finder is one more level of nesting, and the deadline holds, so
    // nested finders (`find -exec find -exec …`) refuse past MAX_DEPTH rather than run out of stack.
    const fd = head === "fd" || head === "fdfind";
    // This xargs's replace strings stay live while its finder, a finder's action and a shell's script are read.
    const liveAt = liveTokens.length;
    if (tokens.size) liveTokens.push(tokens);
    // xargs fills a live replace string in before a finder reads its words, so a word holding one that may come out
    // starting with `-` (`-Q`, `-exeQ`, `Q`; not `./Q`) may be an action word (`-exec`), as may a word the shell
    // builds (`-$x`, which may come out `-Q`). For find it starts one at the next word, as find's never carry their
    // program; every such word does, inside an action too, since a guess may be another test's operand (`-name Q`
    // reads too much: a record more). fd's carry it (`Q` made `-xkillall`, `--exec` made `--exec=killall`): the input
    // may pick the program, xargs-name, an action word holding one included.
    const mayAct = (word) => {
      if (builtName(word.replaceAll("{}", ""))) return true;
      let held = false;
      let dash = word.startsWith("-");
      for (const live of liveTokens) {
        for (const token of live) {
          if (spent() > PARSE_BUDGET_MS) throw new TooLong();
          if (word.includes(token)) held = true;
          if (word.startsWith(token)) dash = true;
          if (held && dash) return true;
        }
      }
      return false;
    };
    if (fd || head === "find" || head === "gfind" || head === "bfs") {
      if ((depth += 1) > MAX_DEPTH) throw new TooDeep();
      record.actions = [];
      for (let j = 1; j < words.length; j += 1) {
        if (spent() > PARSE_BUDGET_MS) throw new TooLong();
        // fd's long forms, with an attached `=value`, or a short-flag cluster holding x or X (`-Hx`, `-0xbash`): what
        // follows the x in the cluster is the action's first word. After -t, -d, -e or -E the rest of the cluster is
        // that flag's value (`-tx`: executables). Any other flag before the x reads as one taking no value, so a wrong
        // guess refuses too much, never too little.
        const long = fd ? /^--exec(?:-batch)?(?:=|$)/.exec(words[j]) : null;
        const cluster = fd && !long ? /^-([A-Za-z0-9]*?)[xX]/.exec(words[j]) : null;
        let at = fd ? long ?? (cluster && !/[tdeE]/.test(cluster[1]) ? cluster : null) : /^-(?:exec|execdir|ok|okdir)$/.exec(words[j]);
        if (liveTokens.length && (fd || !at) && mayAct(words[j])) {
          if (fd) record.xargsName = true;
          else at = [words[j]];
        }
        if (!at) continue;
        let end = j + 1;
        while (end < words.length && words[end] !== ";" && !(!fd && words[end] === "+" && words[end - 1] === "{}")) end += 1;
        const rest = words[j].slice(at[0].length);
        const first = rest ? [rest] : [];
        const before = found.length;
        const prefixes = builtPrefixes;
        const action = command([...first, ...raw.slice(k + j + 1, k + end)], from, [...first.map(() => null), ...spans.slice(k + j + 1, k + end)]);
        // Every record read in the action, a shell action's script too, is the finder's (`byFinder`, and in `actions`):
        // it substitutes `{}` inside arguments (`-exec sh -c '{} node' ';'`), passes it on (`sh -c '"$1"' sh {}`), and
        // what any of them prints is the finder's output (`-exec sh -c 'pgrep -f x' ';' | xargs kill`). Pushed one by
        // one: a spread of a long script's records would overflow the call.
        ownFinder(record, before);
        if (action) action.wrappers = wrappers.concat(head, action.wrappers);
        // A built word before the name of any command read in the action, a shell action's script included (a wrapper's
        // value, `env -S {} node`, `sh -c 'env -S "{} node"'`, an assignment), may become the program: find-name.
        if (builtPrefixes > prefixes) record.builtAction = true;
      }
      depth -= 1;
    }
    const shell = SHELLS.has(head) ? shellOptions(head, args) : null;
    if (shell && !shell.noexec && shell.command >= 0 && args[shell.command] !== undefined) nested(args[shell.command]);
    if (head === "eval") nested(args.join(" "));
    liveTokens.length = liveAt;
    // An xargs replace string in the program's name, after every wrapper (`xargs -I CMD env CMD node`, `Xllall`), or in
    // a word before that name from the first xargs on (a wrapper's flag, `env -Q node` made `env -S…`; an env -S
    // string as written, `'\_Q node'`), here or in a command read inside (a shell's script, a finder's action), lets
    // the input pick the program; so does a name or one of those words the shell builds (`"$1"`, `$p`, `-"$x"`), which
    // may come out as the string: xargs-name. As an argument (`xargs -I F wc -l F`) it passes.
    if (tokens.size) {
      // Words × tokens may be long (`xargs -Ia1 -Ia2 … env env …`, or one 300,000-letter word against 60,000
      // tokens): the parse deadline holds for each token.
      const holds = (word) => {
        for (const token of tokens) {
          if (spent() > PARSE_BUDGET_MS) throw new TooLong();
          if (word.includes(token)) return true;
        }
        return false;
      };
      // A bare `{}` builds nothing (an inner `xargs -I {}`); `${…}`, `{a,b}` and the rest still read as built.
      const built = (word) => builtName(word.replaceAll("{}", ""));
      // A `literal` word (a reserved word, a later xargs's own flag) is read only for a replace string.
      const picks = (entry) => holds(entry.word) || (!entry.assign && !entry.literal && built(entry.word));
      if (oddToken) record.xargsName = true;
      for (let r = recordAt; !record.xargsName && r < found.length; r += 1) {
        const { path, lead: before, owned } = found[r];
        const words = r > recordAt ? before : before.filter((entry) => entry.at >= afterXargs);
        if (holds(path) || built(path) || words.some(picks) || (r > recordAt && (owned ?? []).some(holds))) record.xargsName = true;
      }
      for (let b = bareAt; !record.xargsName && b < bareLeads.length; b += 1) if (bareLeads[b].some(picks)) record.xargsName = true;
      // A shell run by xargs decodes its `$'…'` after xargs fills the token in, so a token written inside one
      // (`xargs -I 51 sh -c "$'\x51'illall node"` runs `killall node`) is gone from the words read above.
      // A `$'` in a single-quoted span is no ANSI-C quote (`sh -c "grep -c '^$' F"`); one in double quotes still reads
      // as one, so a shell another layer down is covered.
      const ansiIn = (text) => {
        const out = [];
        let dq = false;
        for (let j = 0; j < text.length; j += 1) {
          const c = text[j];
          if (c === "\\") j += 1;
          else if (c === '"') dq = !dq;
          else if (c === "'" && !dq) {
            const end = text.indexOf("'", j + 1);
            if (end < 0) break;
            j = end;
          } else if (c === "$" && text[j + 1] === "'") {
            const quoted = /\$'((?:[^'\\]|\\[\s\S])*)'?/y;
            quoted.lastIndex = j;
            out.push(quoted.exec(text)[1]);
            j = quoted.lastIndex - 1;
          }
        }
        return out;
      };
      for (let p = Math.max(afterXargs, 0); !record.xargsName && p < raw.length; p += 1) {
        if (ansiIn(String(raw[p])).some(holds)) record.xargsName = true;
      }
      // One a shell read inside writes with escapes the outer word never shows as `$'` (`sh -c "sh -c \\\$\\'\\\\x51…"`)
      // is checked as the inner read met it.
      for (let a = ansiAt; !record.xargsName && a < ansiRaw.length; a += 1) if (holds(ansiRaw[a])) record.xargsName = true;
    }
    return record;
  }

  function readHeredocs(docs) {
    for (const doc of docs) {
      let body = "";
      const start = i;
      let end = i;
      let closed = false;
      while (i < src.length) {
        end = i;
        const nl = src.indexOf("\n", i) < 0 ? src.length : src.indexOf("\n", i);
        let line = src.slice(i, nl);
        i = Math.min(nl + 1, src.length);
        // An unquoted heredoc joins `\<newline>` lines before it looks for the delimiter: `EO\<newline>F` ends it.
        while (!doc.quoted && /(?:^|[^\\])(?:\\\\)*\\$/.test(line) && i < src.length) {
          const next = src.indexOf("\n", i) < 0 ? src.length : src.indexOf("\n", i);
          line = line.slice(0, -1) + src.slice(i, next);
          i = Math.min(next + 1, src.length);
        }
        if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.delim) {
          closed = true;
          break;
        }
        body += `${line}\n`;
        end = i;
      }
      // `bash <<EOF` runs its body; an unquoted heredoc runs the substitutions in it first, whoever reads it.
      inputs.push(body);
      // `<<'EOF'`: bash expands nothing in it. Kept by its place in `src`, so equal text elsewhere is still read; only
      // a body closed by a plain delimiter, since a misread one (`'EOF'$(echo)`) or none would run on over live text.
      if (doc.quoted && closed && /^[A-Za-z0-9_.-]+$/.test(doc.delim)) literal.push({ src, start, end, input: inputs.length - 1 });
      fed.push(doc.reader());
      if (feedsShell(doc.reader())) feed(body, doc.reader());
      if (!doc.quoted) nested(body, true);
    }
  }

  // A shell reading its script from stdin: `bash`, `sh -s`, not `bash -c '…'` or `bash -n`; for a group's input,
  // `(bash) <<< '…'` or `{ sh; } <<EOF`, any shell in it that does not redirect its own stdin. A group is a range of
  // `found`, counted from a running sum, so `(true;(true;…))` stays linear.
  // The records found since `before` are `finder`'s: marked `byFinder`, and added to its `actions` one by one.
  function ownFinder(finder, before) {
    for (let r = before; r < found.length; r += 1) {
      found[r].byFinder = true;
      finder.actions.push(found[r]);
    }
  }
  // A script fed on stdin to `owner` is read; when a finder (or a group holding one) takes it, the script's records
  // are the finder's, as its actions' are (`find … -exec sh -s {} ';' <<'EOF'`).
  // In a group, or a finder's action holding finders of its own (`find -exec sh -c 'find -exec sh ; | xargs kill'`),
  // every finder may be the one whose shell reads it: each gets the same records by reference (`fedTo`), not a copy,
  // so many finders and a long script stay linear.
  function feed(text, reader) {
    const before = found.length;
    const prefixes = builtPrefixes;
    nested(text);
    const finders = reader?.actions ? [reader].concat(reader.actions.filter((r) => r.actions)) : reader && "start" in reader ? found.slice(reader.start, reader.end).filter((r) => r.actions) : [];
    if (!finders.length) return;
    const script = found.slice(before);
    for (const each of script) each.byFinder = true;
    for (const finder of finders) {
      (finder.fedTo ??= []).push(script);
      if (builtPrefixes > prefixes) finder.builtAction = true;
    }
  }
  const readers = [0];
  function feedsShell(owner) {
    if (owner && "start" in owner) {
      for (let k = readers.length - 1; k < owner.end; k += 1) {
        readers.push(readers[k] + (!found[k].ownStdin && feedsShell(found[k]) ? 1 : 0));
      }
      return readers[owner.end] - readers[owner.start] > 0;
    }
    // A finder's actions take its stdin (`find . -exec bash ';' <<< '…'`). `actions` already holds every record read
    // inside them, a nested finder's too, so a nested finder is not walked again (that would be exponential).
    if (owner?.actions?.some((action) => !action.actions && feedsShell(action))) return true;
    if (!owner || !SHELLS.has(owner.words[0])) return false;
    const shell = shellOptions(owner.words[0], owner.words.slice(1));
    return shell.command < 0 && !shell.noexec;
  }

  // Reads a shell's options as it does, in order, up to `--` or the first operand. Returns whether it only parses
  // (`-n`, a later `+n` or `+o noexec` turning it back off; bash's `-D` too) and, with `-c`, the index of the command
  // string: the first operand, wherever `-c` sat (`bash -Oc extglob -c '…'`). Each o/O takes the next word
  // (`-On extglob`); zsh and ksh also take an attached `-o` value (`-oerrexit`, `-ono_exec`), whose letters are no flags.
  function shellOptions(shell, args) {
    const attached = shell === "zsh" || shell === "ksh";
    let noexec = false;
    let c = false;
    let k = 0;
    for (; k < args.length && /^[-+]./.test(args[k]); k += 1) {
      if (args[k] === "--") {
        k += 1;
        break;
      }
      if (/^--(?:rcfile|init-file)$/.test(args[k])) k += 1;
      else if (shell === "bash" && /^--dump-(?:po-)?strings$/.test(args[k])) noexec = true;
      else if (/^[-+][A-Za-z][A-Za-z_]*$/.test(args[k])) { // `_` only in an attached zsh name
        const set = args[k][0] === "-";
        const letters = args[k].slice(1);
        let value = k;
        for (let i = 0; i < letters.length; i += 1) {
          const letter = letters[i];
          if (letter === "n") noexec = set;
          if (letter === "D" && shell === "bash" && set) noexec = true;
          if (letter === "c" && set) c = true;
          if (letter !== "o" && letter !== "O") continue;
          if (letter === "o" && attached && i + 1 < letters.length) {
            if (isNoexec(letters.slice(i + 1))) noexec = set;
            break;
          }
          value += 1;
          if (letter === "o" && isNoexec(args[value] ?? "")) noexec = set;
        }
        k = value;
      }
    }
    return { noexec, command: c ? k : -1 };

    // zsh ignores case and underscores in option names: `NO_EXEC` is `noexec`.
    function isNoexec(name) {
      return (attached ? name.toLowerCase().replace(/_/g, "") : name) === "noexec";
    }
  }

  // Reads commands up to `stop` (")" or "`") or the end of the text.
  function list(stop) {
    let words = [];
    let spans = []; // beside `words`: a whole quoted word's place in `src`, or null
    let typed = []; // beside `words`: the word stands in `src` just as it reads, with no quote, escape or expansion
    let word = null;
    let wordStart = 0; // where the word being read began in `src`
    let parts = 0; // how many pieces it was read in: a whole quoted string is one
    let quoted = false;
    let target = null; // after a redirection: "file", "herestring", "heredoc" or "heredoc-" (<<-)
    let output = false; // that "file" redirection writes: its target goes to `writes`
    let from = null;
    let piped = false; // the last `|` had no command record before it (`( … ) |`, `{ …; } |`): the next is still piped
    let last = null;
    let parens = 0;
    const caseAt = []; // each open `case … esac`'s paren depth: a `)` at that depth ends a pattern, not a group
    let patternEnd = false; // the words being ended are a case pattern's (`b?)`): its record runs nothing
    // A case pattern is being read: after `in` or a `;;`, `;&` or `;;&`, up to its `)`. Its `|` is no pipe and a
    // leading `(` (`(a|b)`) opens no group; every record ended in it runs nothing.
    let patternNext = false;
    // Names only: an unquoted `${…}` is one piece of its word, spaces, `|`, `;`, parens and `#` in it included
    // (`n=${q%% *} cmd`, `${p%%|case x in}`). With names off this reader splits it there, as before.
    let braces = 0; // `${` opened and not yet closed by a `}`
    // This reader does not know arithmetic: `$((4*60))`, `((i*2))` and `for ((…))` read their sums as commands. A
    // record read in one is `loose`: only the glob-name rule passes over it; every other rule reads it as before.
    const arithAt = []; // each open `((`'s paren depth
    // An array's `a=(…)` at a command's start holds words, not commands (`f=($d/[AB]-*.png)`): every record ended
    // before the next `)` is loose. A `$(…)` or `<(…)` in it is read by its own list and is not.
    let arrayNext = false;
    // A `[[ … ]]` test's `(`, as in `@(f*|b?)`: its records up to the `]]`, a newline, `;`, `&`, `&&` or `||` are
    // loose (a test's pattern, never a command).
    let testOpen = false;
    let globbed = false; // the command name being read had a `(…)` pattern in it
    let redirected = false; // the command being read has a redirection: a `case` after it is a command's name
    let ownStdin = false; // the command being read gives itself other stdin: a group's input is not its
    let stdinFrom = null; // a `<` or `<&` waiting for its target word: only `/dev/null` or `-` gives other stdin
    let readsFile = false; // the command being read has a redirect onto its stdin that sets `readsIn`
    // The redirections of the command being read, { kind, word, typed, last } on its record: "read" (`< file`, no
    // descriptor named), "doc" (a heredoc onto stdin), "write" (`> file`, `>> file`), "dup" (`2>&1` alone) or "other";
    // the target word, whether it stands in the line just as it reads, and whether no word of the command follows.
    let redirects = [];
    // Whether an `&&` or `||` stands before the command being read in its own list (`false && cat …`, a newline after
    // the operator too), and whether the last command ended held any word: a `;`, `&` or newline after one ends the list.
    let chained = false;
    let ended = false;
    const redirect = (kind) => {
      form.redirects += 1;
      redirects.push({ kind, word: null, typed: false, after: words.length });
    };
    let lead = true; // only reserved words so far: a `case` or `esac` here is the keyword
    let subject = 0; // the words after `case` (its subject and `in`) that are never keywords
    const pending = [];
    let herestrings = [];
    const append = (text) => {
      parts = word === null ? 1 : parts + 1;
      word = (word ?? "") + text;
    };
    const endWord = () => {
      if (word === null) return;
      if (target) {
        const one = redirects.at(-1);
        Object.assign(one, { word, typed: src.slice(wordStart, i) === word });
        if (one.kind === "dup" && word !== "1") one.kind = "other"; // `2>& file` writes the file
      }
      if (target === "heredoc" || target === "heredoc-") {
        const owner = words;
        pending.push({ delim: word, quoted, strip: target === "heredoc-", reader: () => owners.get(owner) ?? null });
      } else if (target === "herestring") herestrings.push(word);
      else if (!target) {
        // Names only: a `case` after a redirection or in an array's `(…)` is a word, and `case x in esac` is a case.
        if (subject) patternNext = (subject -= 1) === 0; // `case case in`, `case esac in`
        else if (lead && !(names && (redirected || arrayNext)) && !quoted && word === "case") {
          caseAt.push(parens);
          subject = 2;
        } else if (!quoted && word === "esac" && (lead || (names && patternNext && words.at(-1) === "in"))) {
          // `esac` ends a case at a command's start, or straight after `in` (`case x in esac`).
          caseAt.pop();
          patternNext = false;
        }
        else if (lead && !quoted && word === "function") defines = true;
        if (top && lead && !quoted) {
          if (COMPOUND_OPENS.has(word)) flow.nest += 1;
          else if (COMPOUND_CLOSES.has(word) && (flow.nest -= 1) < 0) flow.lost = true;
        }
        if (names && lead && !quoted && /^(?:while|until|repeat)$/.test(word)) flow.again = true;
        if (quoted || !LEADING.has(word) || (names && word === "-p" && words.at(-1) !== "time")) lead = false;
        words.push(word);
        // Only a word that runs from its opening quote to the same quote: a `)` that closed a substitution is not in it.
        const whole = quoted && parts === 1 && (src[wordStart] === "'" || src[wordStart] === '"') && i - wordStart >= 2 && src[i - 1] === src[wordStart];
        spans.push(whole ? { src, start: wordStart, end: i } : null);
        typed.push(src.slice(wordStart, i) === word);
      } else if (target === "file" && stdinFrom) {
        // `bash </dev/null` or `bash <&-` reads no group input; any other file or descriptor may be it (`0<&0`,
        // `/dev/stdin`, a link to it, `3<&0` earlier).
        // The last stdin redirect wins: `bash </dev/null <&3` reads fd 3 again.
        ownStdin = word === (stdinFrom === "dup" ? "-" : "/dev/null");
      }
      // A descriptor duplicated (`>&2`) writes no file; `> 2` writes one named 2.
      if (target === "file" && output && !(output === "dup" && /^(?:\d+|-)$/.test(word))) {
        writes.push(word);
        if (names) flow.wrote.push({ word, stmt: flow.stmt });
        if (/^[A-Za-z0-9_.\/-]+$/.test(word) && src.slice(wordStart, i) === word) writeSpans.push({ src, start: wordStart, end: i });
      }
      stdinFrom = null;
      word = null;
      quoted = false;
      target = null;
      output = false;
    };
    // The line's own list, outside every compound command, group, case and arithmetic: a statement may end here.
    const outside = () => stop === null && depth === 0 && flow.nest === 0 && parens === 0 && caseAt.length === 0 && arithAt.length === 0 && !arith;
    const owners = new Map(); // a command's words → its record, or a group's records, for the heredocs it reads
    const groups = []; // where each open `(` or `{` group's records start in `found`
    let closed = null; // the group a `)` or `}` just closed, as a range of `found`: `( … ) <<< x` feeds it
    const endCommand = (pipe) => {
      endWord();
      target = null;
      for (const w of words) { // `{`, `if true; then {`, `{ {`, `time {`: each opens a group
        if (w === "{") {
          groups.push(found.length);
          grouped = true;
        } else if (!LEADING.has(w)) break;
      }
      for (let k = 0; k < words.length; k += 1) {
        if (typed[k] === true && SKIPS.has(words[k])) form.skip = true;
        if (!LEADING.has(words[k])) break;
      }
      ended = words.length > 0;
      const record = words.length ? command(words, from, spans, typed) : null;
      if (record) record.skippable = chained || form.skip;
      // The line's own command, in no substitution and no nested script (whose text may be built before it is read).
      if (record && stop === null && depth === 0) record.direct = true;
      // Names only: a command that runs a program and leaves no record of one. Redirects alone, or beside assignments
      // (`< /dev/stdin`, `2>&1`: zsh runs `$READNULLCMD` or `$NULLCMD` on them), unless they follow a closing word
      // typed bare or a group's `)`, whose compound they belong to (`done 2>/dev/null`, `( … ) 2>&1`); and a
      // reserved word not typed bare (`'fi'`).
      if (names && !record?.words.length && (redirected ? !(words.length ? words.every((w, k) => COMPOUND_CLOSES.has(w) && typed[k] === true) : closed) : !record && typed.some((bare) => !bare))) flow.unnamed = true;
      // The first `|`'s place in `found`: every record read after it may be fed by it (a group past a newline, a
      // substitution in the reader, a writer that left no record such as `command -V`).
      if (pipe) pipeAt = Math.min(pipeAt, found.length);
      if (record) record.ownStdin = ownStdin;
      if (record) record.readsFile = readsFile;
      else if (readsFile) looseIn = true;
      readsFile = false;
      if (record) record.redirects = redirects.map(({ after, ...one }) => ({ ...one, last: after === words.length }));
      redirects = [];
      if (record && (patternEnd || patternNext)) record.pattern = true;
      if (record && (arith || arithAt.length > 0 || arrayNext || testOpen)) record.loose = true;
      if (record && (arith || arithAt.length > 0)) record.math = true;
      if (record && globbed) record.globbed = true;
      globbed = false;
      redirected = false;
      patternEnd = false;
      if (record) record.piped = piped || from !== null;
      // A pipe sets it; an empty end (`|` then a newline, or a `(`) keeps it; any other command clears it.
      piped = pipe || (!words.length && piped);
      ownStdin = false;
      stdinFrom = null;
      lead = true;
      subject = 0;
      if (words.length && words.every((w) => w === "}")) {
        for (const _ of words) if (groups.length) closed = { start: groups.pop(), end: found.length };
      }
      const owner = record ?? (closed && (!words.length || words[0] === "}") ? closed : null);
      if (owner) owners.set(words, owner);
      closed = null;
      for (const text of herestrings) {
        inputs.push(text);
        fed.push(owner);
      }
      if (feedsShell(owner)) for (const text of herestrings) feed(text, owner); // `bash <<< '…'`
      herestrings = [];
      last = record;
      from = pipe ? record : null;
      if (words.includes("]]")) testOpen = false;
      words = [];
      spans = [];
      typed = [];
    };
    while (i < src.length) {
      if ((ticks += 1) % 4096 === 0 && spent() > PARSE_BUDGET_MS) throw new TooLong();
      const c = src[i];
      if (word === null) wordStart = i;
      if (c === ")" && word === "esac" && !quoted && !words.length) endWord(); // `esac)` closes the case first
      if (names && c === "(" && subject === 1 && word !== null) endWord(); // `case x in(a)`: the `in` ends first
      // Names only: `flow.doubled` marks every `((` outside quotes, but for a `$((`: one where a command starts, one
      // joined to the word before it (`if((…))`, `do((…))`, `!((…))`), and one arithCloses() cannot follow to its
      // `))` (a quote inside it, the look-ahead spent). The shell may read any of them as arithmetic.
      if (names && c === "(" && src[i + 1] === "(" && src[i - 1] !== "$") flow.doubled = true;
      if (stop === "`" && c === "`") {
        i += 1;
        break;
      }
      // Names only: inside a `${…}`, a space, `|`, `;`, `&`, paren, `#` or newline is part of the word (`${p%%|*}`,
      // `${x:-)}`); a `<(…)`, `$(…)`, backticks and quotes in it are read as they are anywhere.
      const inBraces = names && braces > 0 && /[\s|;&()#<>]/.test(c) && !((c === "<" || c === ">") && src[i + 1] === "(");
      const pattern = !inBraces && c === ")" && caseAt.length > 0 && caseAt.at(-1) === parens;
      if (inBraces) {
        append(c);
        i += 1;
        continue;
      }
      if (stop === ")" && c === ")" && parens === 0 && !pattern) {
        i += 1;
        break;
      }
      if (c === "\\") {
        // `\<newline>` is a line continuation, not a quote: `<<EO\<newline>F` is an unquoted heredoc.
        if (src[i + 1] !== "\n") {
          append(src[i + 1] ?? "");
          quoted = true;
        }
        i += 2;
      } else if (c === "'") {
        const end = src.indexOf("'", i + 1) < 0 ? src.length : src.indexOf("'", i + 1);
        append(src.slice(i + 1, end));
        quoted = true;
        i = end + 1;
      } else if (c === '"') {
        i += 1;
        append(doubleQuoted('"'));
        quoted = true;
      } else if (c === "$" && src[i + 1] === "$" && /['"{$]/.test(src[i + 2] ?? "")) {
        // `$$` is one token, the shell's pid, paired from the left: the `'`, `"` or `{` after it opens no `$'…'`,
        // `$"…"` or `${…}`, and in `$$$'…'` the third `$` does open one.
        append("$$");
        i += 2;
      } else if (c === "$" && src[i + 1] === "'") {
        i += 2;
        append(ansiC());
        quoted = true;
      } else if (c === "$" && src[i + 1] === '"') {
        i += 2;
        append(doubleQuoted('"'));
        quoted = true;
      } else if (c === "$" && src[i + 1] === "(") {
        i += 2;
        append(substitution(")"));
      } else if (c === "`") {
        i += 1;
        append(substitution("`"));
      } else if ((c === "<" || c === ">") && src[i + 1] === "(") {
        endWord();
        i += 2;
        ran = true;
        if ((depth += 1) > MAX_DEPTH) throw new TooDeep();
        list(")");
        depth -= 1;
        target = null; // `2> >(cat >&2) gh …`: the substitution was the redirection's target
      } else if (names && c === "$" && src[i + 1] === "{" && /[\s|]/.test(src[i + 2] ?? "")) {
        // ksh's and bash 5.3's `${ cmd;}` or `${| cmd;}` runs commands this read does not take apart (an argument's
        // `echo ${ cmd;}`, or one kept whole inside a `${…}`): refused.
        opaque = true;
        append("${");
        i += 2;
      } else if (names && c === "$" && src[i + 1] === "{" && !/[\s|]/.test(src[i + 2] ?? "")) {
        // A parameter's `${…}`: kept whole as one piece of its word up to its `}`.
        append("${");
        braces += 1;
        i += 2;
      } else if (c === "}" && braces > 0) {
        braces -= 1;
        append(c);
        i += 1;
      } else if (c === "#" && word === null && !(names && (arith || arithAt.length))) {
        // In arithmetic a `#` is no comment (`(( # ))`, `16#ff`): bash reads on to the `))`.
        form.comment = true;
        while (i < src.length && src[i] !== "\n") i += 1;
      } else if (c === " " || c === "\t") {
        endWord();
        i += 1;
      } else if (c === "\n") {
        endCommand(false);
        if (ended) chained = false;
        testOpen = false;
        i += 1;
        // Backticks end at the first unescaped backtick, even inside a heredoc body opened in them (bash and zsh), and
        // strip one level of backslashes first, so what follows may run: a heredoc opened anywhere inside backticks,
        // a `$(…)` in them too, is not trusted (`echo \`cat <<'EOF'<newline>x\` ; <live call><newline>EOF`).
        if (backticks && pending.length) bareWrapper = true;
        readHeredocs(pending.splice(0));
        if (top && outside()) {
          flow.stmt += 1;
          if (piped) flow.fed.push(flow.stmt); // the pipe before the newline runs on into the next statement
        }
      } else if (c === "&" && src[i + 1] === ">") {
        endWord();
        i += src[i + 2] === ">" ? 3 : 2;
        target = "file";
        output = true;
        redirected = true;
        redirect("other");
      } else if (c === ";" || c === "&" || c === "|") {
        endCommand(c === "|" && src[i + 1] !== "|" && !(names && patternNext));
        if (c !== ";" && src[i + 1] === c) chained = true;
        else if (c !== "|" && ended) chained = false;
        if (names && c === "&" && src[i + 1] !== "&") flow.async = true;
        if (top && (c !== "|" || src[i + 1] === "|") && outside()) {
          flow.stmt += 1;
          if (piped) flow.fed.push(flow.stmt);
        }
        if (c !== "|" || src[i + 1] === "|") testOpen = false;
        if (c !== "|" || src[i + 1] === "|") patternNext = false; // no pattern follows a `;`, `&`, `&&` or `||`
        // A body's `;;`, `;&` or `;;&`: a pattern or `esac` comes next.
        if (c === ";" && (src[i + 1] === ";" || src[i + 1] === "&") && caseAt.length > 0 && caseAt.at(-1) === parens) patternNext = true;
        i += src[i + 1] === c || (c === "|" && src[i + 1] === "&") || (c === ";" && src[i + 1] === "&") ? 2 : 1;
        if (patternNext && src[i - 1] === ";" && src[i] === "&") i += 1; // `;;&`
      } else if (names && c === "(" && patternNext && word === null && caseAt.length > 0 && caseAt.at(-1) === parens) {
        // A pattern's leading `(` (`(MERGED|CLOSED) …`) opens no group, but still ends the words before it (the case's
        // subject, as before), so the pattern is read as its own record, never one with the subject.
        endCommand(false);
        i += 1;
      } else if (pattern) {
        patternEnd = true;
        endCommand(false); // a case pattern's end: `x) cmd;;`
        patternNext = false;
        i += 1;
      } else if (names && c === "(" && word !== null && word !== "=" && loopList(words) && listGroup(src, i) > i) {
        // Names only: in a `for`/`select` word list, a `(…)` joined to a word is a zsh glob qualifier or a zsh or
        // extglob group (`~/r/*(/)`, `*.(js|ts)`, `@(a|b)`), part of the word, not a subshell: the words after it are
        // still the list. One that may run code (zsh's `e` and `+` qualifiers, and zsh's `=(…)`, which runs
        // its group) is read as before.
        const end = listGroup(src, i);
        append(src.slice(i, end + 1));
        i = end + 1;
      } else if (c === "(" || c === ")") {
        // A `(` after a command word: `cat() …`, `cat ()`, `a=(…)`; not after reserved words alone (`if ( … )`).
        if (c === "(" && ((word !== null && (quoted || !LEADING.has(word))) || !lead)) defines = true;
        // A `(…)` inside the command name (`/usr/bin/k(i)llall`, `g@(h)`) is a zsh or extglob pattern: glob-name.
        // After a wrapper any word may be the name (`timeout 5 …`, `sudo -u root …`), so there every such word counts.
        if (c === "(" && word !== null && src[i + 1] !== ")" && !/=$/.test(word) && (words.every(beforeName) || words.some(wrapper))) globbed = true;
        // `((…))`, `for ((…))` and `if ((…))` are arithmetic: the records read in them are loose.
        const doubled = c === "(" && src[i + 1] === "(" && word === null && words.every((w) => w === "for" || LEADING.has(w));
        if (doubled && arithCloses(i)) arithAt.push(parens);
        const array = c === "(" && word !== null && !quoted && /=$/.test(word) && ASSIGN.test(word) && words.every((w) => ASSIGN.test(w) || LEADING.has(w));
        const test = c === "(" && words[words.findIndex((w) => !LEADING.has(w))] === "[[" && !words.includes("]]");
        endCommand(false);
        if (test) testOpen = true;
        arrayNext = array; // set by an array's `(`, cleared by the next `(` or `)`
        if (c === "(") {
          groups.push(found.length);
          grouped = true;
        } else if (groups.length) closed = { start: groups.pop(), end: found.length };
        parens += c === "(" ? 1 : -1;
        if (c === ")" && arithAt.length > 0 && arithAt.at(-1) === parens) arithAt.pop();
        i += 1;
      } else if (names && (c === "<" || c === ">") && (arith || arithAt.length > 0)) {
        // Names only: in arithmetic `<`, `<<`, `>` and `>>` compare or shift (`(( # <<EOF ))`): no heredoc, no file.
        endWord();
        i += src[i + 1] === c || src[i + 1] === "=" ? 2 : 1;
      } else if (c === "<" || c === ">") {
        const fd = word !== null && !quoted && /^\d+$/.test(word) ? word : null;
        if (fd !== null) word = null; // the descriptor of `2>&1`
        else endWord();
        redirected = true;
        const zero = fd !== null && /^0+$/.test(fd); // bash reads `00<` as descriptor 0
        const stdin = c === "<" && (fd === null || zero);
        if (stdin && src[i + 1] === "<") ownStdin = true; // its own here-string or heredoc
        if (src.startsWith("<<<", i)) {
          i += 3;
          target = "herestring";
          redirect("other");
        } else if (src.startsWith("<<", i)) {
          i += 2;
          target = src[i] === "-" ? "heredoc-" : "heredoc";
          if (src[i] === "-") i += 1;
          redirect(stdin ? "doc" : "other");
        } else {
          if (stdin || zero) readsIn = readsFile = true;
          i += 1;
          const writing = c === ">" || src[i] === ">"; // `>`, `>>`, `>|`, `<>`
          if (src[i] === ">" || src[i] === "|" || (c === "<" && src[i] === ">")) i += 1;
          const plainIn = stdin && fd === null && src[i - 1] === "<" && src[i] !== "&";
          const copy = fd === "2" && c === ">" && src[i] === "&";
          if (stdin && src[i - 1] === "<") stdinFrom = src[i] === "&" ? "dup" : "file";
          if (writing && src[i] === "&") output = "dup"; // `>&2`, `>&-`; `>& file` writes the file
          else output = writing;
          if (src[i] === "&") i += 1;
          target = "file";
          redirect(plainIn ? "read" : c === "<" || zero ? "other" : copy ? "dup" : fd === null ? "write" : "other");
        }
      } else {
        append(c);
        i += 1;
      }
    }
    endCommand(false);
    return last;
  }

  if (asText) doubleQuoted(null);
  else list(null);
  return found;
}

const mergeReason = () => {
  const gate = process.env.RIVET_MERGE_GATE?.trim();
  const door = gate ? `merges go through \`${gate}\`` : "merges go through your own gate (RIVET_MERGE_GATE names its command)";
  return `${door}: a direct merge skips the review and checks that gate stands for, and can go past a branch rule.`;
};
const KILL_REASON =
  "a kill by name pattern reaches other chats' processes and the tools running them. Stop only what you started: `kill <saved pid>`, `kill $(lsof -ti tcp:<port> -sTCP:LISTEN)` after checking the listener's cwd, or `pkill -P <your pid>`.";
const PRUNE_REASON =
  "docker volume/system prune deletes every project's unattached volumes on this machine and cannot be undone. Remove only your own container and its named volume: `docker rm -f <yours>`, `docker volume rm <name>`.";
const DEEP_REASON =
  "the command nests `eval`, `bash -c` or `$(…)` too deeply for the hard-lines hook to read, so it cannot tell whether a hard line is in it. Split it into plain commands.";
const TIME_REASON =
  "the hard-lines hook ran out of time reading this line (the machine may be busy), so it cannot tell whether a hard line is in it. If it was refused, run it again unchanged once the machine is less busy; never split it to get past the hook. If it ran, do not run it again.";

// Fail closed: no parser reads every bash form, so a line that mentions a merge passes
// only when it is plainly read. Every command in it is a data command (git's plain subcommands with no option but
// `-C`, gh's own subcommands, a fully literal `gh api` or curl, echo, cat, grep …) under a literal name with no
// assignment before it, nothing in it runs as code
// (`<(…)`, a shell's, eval's or group's script), every mention sits in a word or a here-string/heredoc of one of
// those commands, a word that mentions it holds no `$(…)` (the read around one may be wrong), and gh's subcommand
// and verb are literal. A `$(cat <<'EOF' … EOF)` commit message passes. `merge-pr.mjs` names no merge: it is the door.
const UNRESOLVED_REASON =
  "This line mentions a merge (`gh pr merge`, a REST or GraphQL merge) in a form the hook cannot read plainly, so it is refused: run plain commands, with text that mentions a merge kept in a quoted argument or a quoted heredoc of git, gh, echo, cat or grep.";
const MERGE_TEXT = /pulls\/[^/\s]+\/merge\b|mergepullrequest|enablepullrequestautomerge/;
// `gh`, then `pr`, then `merge`, however far apart, within one command's text (`gh -R a/b -R a/b … pr merge`): the
// earliest of each after the last is the best chance, so one pass per part is enough.
function ghPrMerge(text) {
  for (const part of text.split(/[;&|\n]/)) {
    let at = 0;
    for (const re of [/\bgh\b/g, /\bpr\b/g, /\bmerge\b/g]) {
      re.lastIndex = at;
      if (!re.exec(part)) {
        at = -1;
        break;
      }
      at = re.lastIndex;
    }
    if (at >= 0) return true;
  }
  return false;
}
const DATA_HEADS = new Set(["echo", "printf", "cat", "tee", "grep", "egrep", "fgrep", "rg", "head", "tail", "wc", "ls", "cd", "pwd", "true", "false", ":", "test", "[", "diff", "jq", "mkdir", "touch", "cp", "mv", "sort", "uniq", "cut", "tr"]);
const GH_DATA = new Set(["pr", "issue", "run", "workflow", "repo", "release", "label", "search", "browse", "status"]);
const GIT_DATA = new Set(["add", "commit", "status", "log", "diff", "show", "fetch", "push", "pull", "rev-parse", "branch", "checkout", "switch", "tag", "notes", "grep", "ls-files", "restore", "rm", "mv", "merge-base", "rev-list", "remote"]);
const mentions = (text) => {
  const flat = text.toLowerCase().replace(/\\\n/g, "").replace(/[ \t\r\f\v]+/g, " ");
  return MERGE_TEXT.test(flat) || ghPrMerge(flat);
};

function isData(record) {
  if (!record || "start" in record) return false; // a group: its input reaches every command in it
  const [head, ...args] = record.words;
  if (record.wrappers.some((w) => w !== "command" && w !== "time")) return false; // xargs, sudo, env -S, nohup …
  if (record.assigns.length) return false; // `GIT_SSH_COMMAND=… git fetch`, `PAGER=… gh pr view`
  if (DATA_HEADS.has(head)) return true;
  if (head === "git") {
    const sub = gitWords(args);
    // Only `-C dir`, `-P` and `--no-pager` before the subcommand: `-cname=value`, `--exec-path` … can run code.
    const globals = args.slice(0, args.length - sub.length);
    for (let k = 0; k < globals.length; k += 1) {
      if (globals[k] === "-C") k += 1;
      else if (globals[k] !== "-P" && globals[k] !== "--no-pager") return false;
    }
    // A local merge: only these options, typed out, and literal refs. A strategy runs a program
    // (`-s`, `-X`), and `-e`, `-F`, `--continue` or a message could put the line's text in an editor or a commit.
    if (sub[0] === "merge") {
      return sub.slice(1).every((a) => (a.startsWith("-") ? /^(?:-q|--quiet|-v|--verbose|--ff|--ff-only|--no-ff|--no-edit|--no-commit|--squash|--no-squash|--stat|--no-stat|-n|--no-verify|--progress|--no-progress|--abort|--quit)$/.test(a) : /^[A-Za-z0-9][A-Za-z0-9._\/@^~-]*$/.test(a)));
    }
    return GIT_DATA.has(sub[0]);
  }
  // A REST or GraphQL call is data only when the merge rule sees all of it: every word literal (`-X "${M:-PUT}"`
  // hides a PUT), and no method or payload from stdin, a file or a config (`--input -`, `query=@-`, `-sSK cfg`,
  // `--expand-request`). A literal `-X PUT` or mutation is the merge rule's.
  const literal = args.every((a) => !/[$\u0000\u0001]/.test(a));
  // curl takes a long option by any unique prefix (`--req`): one naming --request, --config or --variable counts.
  const names = (a) => /^--[a-z]/.test(a) && ["--request", "--config", "--variable"].some((full) => full.startsWith(a.split("=")[0]));
  if (head === "curl") return literal && !args.some((a) => /^-[A-Za-z0-9]*K|^--expand-/.test(a) || names(a));
  if (head !== "gh") return false;
  const [sub] = ghWords(args);
  if (sub === "api") return literal && !args.some((a) => a.includes("@") || /^--input/.test(a));
  return GH_DATA.has(sub); // gh's own commands, never an alias (`gh m 7396`) or an extension
}
const callsApi = (record) => record && !("start" in record) && (record.words[0] === "curl" || (record.words[0] === "gh" && ghWords(record.words.slice(1))[0] === "api"));

const dynamic = (w) => /[$\u0000\u0001]/.test(w ?? "");
/** A name or a gh verb the shell builds: refused whatever else the line says. */
function builtVerb(commands) {
  const expands = (w) => dynamic(w) || /[{}*?[\]]/.test(w ?? ""); // a substitution, a brace or a glob
  for (const { words } of commands) {
    if (dynamic(words[0]) && words.some((w) => /merge/i.test(w))) return true; // `$G pr merge 42`
    if (words[0] === "gh") {
      const [sub, verb] = ghWords(words.slice(1));
      if (expands(sub) || (sub === "pr" && expands(verb))) return true; // `gh pr $v 42`, `gh pr {,}merge 42`
    }
  }
  return false;
}

/** `text` with each { start, end } span replaced by `fill`, in one pass: a long line's cuts stay linear. */
function without(text, spans, fill) {
  const kept = [];
  let at = 0;
  for (const { start, end } of [...spans].sort((a, b) => a.start - b.start)) {
    if (start < at) continue; // a span inside one already cut
    kept.push(text.slice(at, start));
    at = end;
  }
  kept.push(text.slice(at));
  return kept.join(fill);
}

function mergeUnresolved(command, commands) {
  if (builtVerb(commands)) return true;
  // A plain path a redirection writes to is a file's name, never a word of the command:
  // `gh pr checks 1 > /s/gate-merge-rules/x.log` names no merge. Each is cut from the text, a space in its place.
  // Only beside quiet data commands and fixed programs: `node -e`, xargs or `git fetch --upload-pack=…` could build
  // the verb from the file's name.
  const beside = commands.every((record) => (isData(record) && quiet(record)) || fixedProgram(record));
  const text = beside ? without(command, writeSpans.filter(({ src }) => src === command), " ") : command;
  const raw = mentions(text.replace(/\\\n/g, "").replace(/['"\\]/g, ""));
  const said = commands.filter(({ words }) => mentions(words.join(" ")));
  const fedWith = fed.filter((_, k) => mentions(inputs[k]));
  if (!raw && !said.length && !fedWith.length) return false;
  if (said.some(({ words }) => words.some((w) => /[\u0000\u0001]/.test(w) && mentions(w)))) return true;
  if (commands.some(({ words }) => dynamic(words[0]))) return true; // `$(echo gh) pr merge`
  if (ran || !commands.every(isData)) return true;
  if (fedWith.some((owner) => !isData(owner) || callsApi(owner))) return true; // `gh api graphql --input - <<EOF`
  return raw && !said.length && !fedWith.length; // the text names a merge the read lost
}

// Quoted text is no merge. A line the rule above refuses still passes when
// every mention of a merge sits in text that goes nowhere a command on the line can run it (a brief handed to
// `rivet-chat.mjs` is text for another chat, whose own calls pass this hook):
// - one whole quoted word with nothing for the shell to expand, the value of --title, --body or --comment of a plain
//   `gh pr|issue create|edit|comment|close|review`, or of -m of a plain `git commit`;
// - the body of a quoted heredoc (`<<'EOF'`) of a data command, bar tee, a REST or GraphQL call and gh outside pr/issue;
// - a message to a chat or for the owner to read, by messageValues() below: the value of --text of `rivet-chat.mjs send` and
//   `say.mjs`, or of --prompt of `rivet-chat.mjs new`, and the quoted heredoc a plain `rivet-chat.mjs send … --text-file -`
//   reads, with nothing chained after it;
// - the text of a fixed sender, by senderCall() below;
// and every other command is a data command, a fixed sender or one of the fixed programs below, every file the line writes ends .md,
// .txt or .log, and nothing on it copies or moves a file (the text must not land where a listed script is run or
// imported from). With that text cut out, the rest must mention no merge at all. The lists are fixed by the owner's
// monitor: nothing joins them without that word.
const TEXT_VERBS = new Set(["create", "edit", "comment", "close", "review"]);
const TEXT_FLAGS = new Set(["--title", "-t", "--body", "-b", "--comment", "-c"]);
const BESIDE_SCRIPTS = new Set(["scripts/push-queue.mjs", "scripts/work-status.mjs", "scripts/rivet-chat.mjs"]);
const MOVERS = new Set(["tee", "cp", "mv", "ln", "sort", "uniq"]);
const TEXT_FILE = /\.(?:md|txt|log)$/;
const bareName = ({ words, path }) => path === words[0]; // `/tmp/x/gh` could be anything
// Data commands that write no file but through the shell's own redirects, which the line's `writes` hold. The rest
// can put text where a listed script runs it: `git log --output=scripts/x.mjs`, `gh release download -O`, `curl -o`.
const QUIET_HEADS = new Set(["echo", "printf", "cat", "grep", "egrep", "fgrep", "rg", "head", "tail", "wc", "ls", "cd", "pwd", "true", "false", ":", "test", "[", "diff", "jq", "mkdir", "touch", "cut", "tr"]);
const QUIET_GIT = new Set(["add", "commit", "status", "log", "diff", "show", "fetch", "push", "rev-parse", "branch", "merge-base", "rev-list", "ls-files"]);
const QUIET_GH = new Set(["pr", "issue", "api", "label", "search", "status"]);
// A short variable in a word (`$S/brief.md`, `"HEAD:refs/heads/${B}"`): a plain name or path the line itself sets,
// or nothing. fixedProgram() below holds its value to plain path letters, with no `-` first and no space to split on.
const SHORT_VAR = /\$(?:[A-Za-z]{1,2}(?![A-Za-z0-9_])|\{[A-Za-z]{1,2}\})/g;
function quiet(record) {
  const head = record.words[0];
  if (QUIET_HEADS.has(head) && head !== "rg" && head !== "printf") return true;
  // Every other word written out, as the pid rule reads it: an expansion or a glob could be any option
  // (`git log $LOG_OPTS`). The text values stand in as plain words; a short variable is read both set and empty.
  // A text option's value that is one substitution (`--body "$(cat <<'EOF' … EOF)"`) is a value too: its commands are
  // on the line and read like the rest.
  const text = new Set(textValues(record).map(({ k }) => k));
  const flag = textFlag(record);
  // Quoted, so it stays one word (`-m $(echo x --edit)` splits into options), and not after two text options
  // (`-m -m '--edit'`: the first takes the second as its value, and the word is an option).
  // An unquoted empty variable is no word to the program (`-m $B -m "$(echo --edit)"`, `-l $B --title "$(echo -e)"`):
  // the look back to the word before the text option passes over each one.
  // Read once, left to right, so a long run of variables costs one step a word.
  const anchor = [0];
  for (let j = 1; j < record.words.length; j += 1) {
    anchor.push(!record.spans?.[j] && /^\$(?:[A-Za-z]{1,2}|\{[A-Za-z]{1,2}\})$/.test(record.words[j]) ? anchor[j - 1] : j);
  }
  const back = (k) => record.words[anchor[k - 2]] ?? "";
  const value = (w, k) => k > 1 && flag && !flag(back(k)) && (text.has(k) || (flag(record.words[k - 1]) && record.spans?.[k] && /^[\u0000\u0001]+$/.test(w)));
  // A short variable stands only as a whole word (`--head "$B"`) or inside a path (`$S/brief.md`): never in an
  // option (`--$O`, `--${P}=sh`), where its value would pick the option, and never in a verb (`gh issue dev$O`).
  const held = (w) => /^\$(?:[A-Za-z]{1,2}|\{[A-Za-z]{1,2}\})$/.test(w) || (!w.startsWith("-") && w.includes("/") && /^[A-Za-z0-9_.\/:@-]*$/.test(w.replace(SHORT_VAR, "")));
  if (record.words.some((w, k) => !value(w, k) && w.replace(SHORT_VAR, "") !== w && !held(w))) return false;
  if (!["x", ""].every((set) => quietWords(record, record.words.map((w, k) => (value(w, k) ? "x" : w.replace(SHORT_VAR, set)))))) return false;
  const args = record.words.slice(1);
  if (head === "git") {
    // The verb comes first, typed out: a global option runs programs of its own (`git -c core.fsmonitor=…`).
    if (!QUIET_GIT.has(args[0])) return false;
    // No form that opens an editor: the editor reads the line's stdin (`git commit --edit <<'EOF'` of `:!` commands).
    // `git add -e|-p|-i` and `git branch --edit-description` open one too.
    if (args[0] === "add") return !args.some((a) => /^(?:-[A-Za-z]*[epi]|--[epi])/.test(a));
    if (args[0] === "branch") return !args.some((a) => /^--e/.test(a));
    if (args[0] !== "commit") return true;
    // A commit: a message option, and beside it only these options and paths. A quoted value that starts with `-`
    // is an option to git when the word before it took another value (`-m -m '--edit'`).
    const plain = /^(?:-[anqsv]*m?|--(?:message|all|allow-empty|allow-empty-message|amend|no-edit|no-verify|quiet))$/;
    return args.some((a) => flag?.(a)) && args.every((a, k) => k === 0 || !a.startsWith("-") || plain.test(a));
  }
  if (head !== "gh") return true;
  // gh's editor reads the line's stdin too (`gh pr comment 1 --editor <<'EOF'`): no word that may hold `-e`.
  // A quoted text value too: any option that takes a value can take the text option as its own
  // (`gh issue create -l --title '-e'`), and the word after it is then an option.
  if (args.some((a) => !/^-R./.test(a) && /^-[A-Za-z]*e|^--editor(?:=|$)/.test(a))) return false;
  // A substituted value cannot be read, so it never follows an option that another option may have taken
  // (`gh issue create -l --title "$(echo -e)"`), and it never finishes an option.
  if (args.some((a, k) => /[\u0000\u0001]/.test(a) && (a.startsWith("-") || back(k + 1).startsWith("-")))) return false;
  // gh finds its command past options (`gh pr --branch b checkout 5`): the command and its verb come first, typed out.
  const [sub, verb] = ghWords(args);
  return [sub, verb ?? "x"].every((w) => /^[a-z][a-z-]*$/.test(w));
}
function quietWords(record, words) {
  const head = words[0];
  const args = words.slice(1);
  if (head === "git") {
    // No option that writes a file or runs a program, by any prefix git takes: --output, --open-files-in-pager and
    // -O, --upload-pack, --receive-pack, --exec, --ext-diff, --textconv. No `ext::` transport, which runs a program.
    return !args.some((a) => SHELL_CHANGES.test(a) || a.includes("::") || /^(?:--(?:o|u|rec|ex|te)|-O)/.test(a));
  }
  // rg's `--pre`, `printf -v`, gh's tree-writing verbs (`pr checkout`, `issue develop`): the pid rule's own read.
  if (!pidData({ ...record, words })) return false;
  if (head !== "gh") return true;
  const [sub, verb] = ghWords(args);
  return QUIET_GH.has(sub) || (sub === "run" && /^(?:view|list|watch)$/.test(verb ?? ""));
}

/** A command that cannot run the line's text: a short literal assignment alone, sleep, a listed script, plainAlone(). */
function fixedProgram(record) {
  const { words, assigns, wrappers } = record;
  if (wrappers.length) return false;
  // One or two letters (`S=…`, `SP=…`): never PATH, IFS or a name a program reads its options from.
  // The value is a plain name or path, never an option: `O=--output=…` or `O='a --output=…'` would make `git log $O`
  // write a file.
  if (!words.length) return assigns.every((a) => /^[A-Za-z]{1,2}=(?:[A-Za-z0-9_.\/:@][A-Za-z0-9_.\/:@-]*)?$/.test(a) && !a.includes("::"));
  if (assigns.length || !bareName(record)) return false;
  const [head, ...args] = words;
  if (head === "sleep") return args.length === 1 && /^\d+$/.test(args[0]);
  // node's own options come before the script; a `{` or `}` word is a function's body.
  if (head === "node") return (BESIDE_SCRIPTS.has((args[0] ?? "").replace(/^\.\//, "")) || sayPath(args[0] ?? "")) && !args.some((a) => a === "{" || a === "}");
  return plainAlone(record);
}

// The owner's message script joins the fixed programs on the monitor's word: only under the home folder, written
// with `~` or in full.
const SAY_SCRIPT = "rivet-rivet/scripts/say.mjs";
function sayPath(word) {
  const home = homedir().replace(/\/+$/, "");
  return word === `~/${SAY_SCRIPT}` || (home !== "" && word === `${home}/${SAY_SCRIPT}`);
}

/** A plain message call (`node scripts/rivet-chat.mjs send|new …`, or the owner's message script): its verb and text option, or null. */
function messageCall(record) {
  const { words, spans, assigns, wrappers } = record;
  if (words[0] !== "node" || !bareName(record) || assigns.length || wrappers.length || !spans || spans[1]) return null;
  if (sayPath(words[1] ?? "")) return { verb: "say", from: 2, flag: "--text" };
  // The verb typed out: rivet-chat reads it as the first word.
  if ((words[1] ?? "").replace(/^\.\//, "") !== "scripts/rivet-chat.mjs" || spans[2]) return null;
  // A Claude chat of this repo, whose own calls pass this hook: another repo's chat, or a Codex one, runs none of it.
  // `new` names its repo and provider; `send` names a chat, found in rivet-chat's registry as rivet-chat finds it.
  const value = (flag) => words.flatMap((w, k) => (k > 2 && words[k - 1] === flag ? [w] : []));
  const repos = value("--repo");
  if (words.some((w) => /^--(?:repo|provider)=/.test(w)) || repos.some((r) => r !== "example-repo")) return null;
  if (words[2] === "send") return sentToThisRepo(words[3] ?? "", repos[0]) ? { verb: "send", from: 3, flag: "--text" } : null;
  if (words[2] === "new" && repos.length === 1 && value("--provider").every((p) => p === "claude")) return { verb: "new", from: 3, flag: "--prompt" };
  return null;
}

/** The chat `send` names (its worktree path, its session or its name, as findChat() in chat-runner.mjs reads it) is one
 * Claude chat of this repo in rivet-chat's registry, whose worktree holds this hook: the registry's `repo` is the
 * caller's word (`adopt --repo`). Only a plain file is read (a FIFO would hold the hook past its time), and capped;
 * rivet-chat itself sends nothing through a link. Any doubt is no. */
const REGISTRY_MAX = 16 * 1024 * 1024;
function sentToThisRepo(ref, repo) {
  if (!/^[\w./@:-]+$/.test(ref) || ref.startsWith("-")) return false;
  const registry = join(homedir(), ".rivet", "chats", "registry.json");
  let chats;
  try {
    const stat = statSync(registry);
    if (!stat.isFile() || stat.size > REGISTRY_MAX) return false;
    chats = Object.values(JSON.parse(readFileSync(registry, "utf8")).chats ?? {});
  } catch {
    return false;
  }
  const byPath = isAbsolute(ref) ? chats.filter((e) => e?.worktree === resolve(ref)) : [];
  const bySession = chats.filter((e) => e?.session === ref);
  const byName = chats.filter((e) => e?.name === ref && (!repo || String(e.repo).toLowerCase() === repo.toLowerCase()));
  const entry = byPath.length ? byPath[0] : bySession.length === 1 ? bySession[0] : byName.length === 1 ? byName[0] : null;
  if (entry?.repo !== "example-repo" || entry.provider !== "claude" || typeof entry.worktree !== "string" || !isAbsolute(entry.worktree)) return false;
  try {
    return statSync(join(entry.worktree, ".claude", "hooks", "hard-lines.mjs")).isFile();
  } catch {
    return false;
  }
}

// rivet-chat types the text into the chat's input, where a line that starts with `!` runs in the shell with no hook
// at all, and one that starts with `/` is a command of the chat's own: such text is never cut, and nor is text with
// a control key in it (Ctrl-A moves to the line's start, Escape and the rest edit the input), only tabs and newlines.
const messageText = (text) => !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Zl}\p{Zp}]/u.test(text) && !/^[^\S\n]*[!/]/m.test(text);
// A note's opener, read on its own line alone (quotedTextOnly(), dataCuts()): the last line before the heredoc's body.
const NOTE_OPENER = /(?:^|;|&&)[ \t]*cat[ \t]*(?:>>?[ \t]*([\w.\/~${}-]+)[ \t]*<<[ \t]*(?:'[\w.-]+'|"[\w.-]+")|<<[ \t]*(?:'[\w.-]+'|"[\w.-]+")[ \t]*>>?[ \t]*([\w.\/~${}-]+))[ \t]*\n$/;

/** The text of a message call: each whole quoted word with nothing to expand after its typed-out text option. */
function messageValues(record) {
  const call = messageCall(record);
  if (!call) return [];
  const { words, spans } = record;
  const out = [];
  for (let k = call.from + 1; k < words.length; k += 1) {
    if (spans[k] && !spans[k - 1] && words[k - 1] === call.flag && !/[$\u0000\u0001]/.test(words[k]) && messageText(words[k])) out.push({ k, ...spans[k] });
  }
  return out;
}

/** A plain `rivet-chat.mjs send … --text-file -`, whose stdin is the message it types into the chat. */
function messageFromStdin(record) {
  const call = messageCall(record);
  if (call?.verb !== "send") return false;
  const { words, spans } = record;
  return words.some((w, k) => k > call.from && w === "-" && words[k - 1] === "--text-file" && !spans[k] && !spans[k - 1]);
}

/** Says which words of a plain gh pr/issue text call or git commit are the options that take text, or null. */
function textFlag(record) {
  const { words } = record;
  if (!isData(record) || !bareName(record)) return null;
  if (words[0] === "gh") {
    const [sub, verb] = ghWords(words.slice(1));
    return (sub === "pr" || sub === "issue") && TEXT_VERBS.has(verb) ? (w) => TEXT_FLAGS.has(w) : null;
  }
  // `-am`; never `-Cm`, `-Fm`, `-tm`, where `m` is the option's value.
  if (words[0] === "git" && gitWords(words.slice(1))[0] === "commit") return (w) => /^(?:--message|-[aenqsv]*m)$/.test(w);
  return null;
}

/** The whole quoted option values of a plain gh pr/issue or git commit call that are text: [{ k, src, start, end }]. */
function textValues(record) {
  const { words, spans } = record;
  const flag = textFlag(record);
  if (!spans || !flag) return [];
  const out = [];
  for (let k = 2; k < words.length; k += 1) {
    if (spans[k] && !spans[k - 1] && flag(words[k - 1]) && !/[$\u0000\u0001]/.test(words[k])) out.push({ k, ...spans[k] });
  }
  return out;
}

// The fixed senders: programs that hand their text to a board or a person and run none of it. `pnpm -s work-status
// update|set|start`, and rivet's `status set`, `ask open|set|status|close` and `chat send`, called by RIVET_BIN
// under the home folder, as `node` on RIVET_SCRIPT there, or by a one- or two-letter name the line's first command
// sets to the first (`H=<RIVET_BIN>; $H …`) and nothing sets again but to `node` on the second, under `$HOME`.
// Never `rivet fix`, which opens a chat. Their text is the whole quoted value of the options below; `chat send`
// types its text into a chat, so it has none here. rivet has no `chat send` today (its `chat` takes set, drop, list
// and wait; any other word ends on the usage line), so the call delivers nothing: a rivet that gains one, or any
// verb that delivers to a chat (`relay` is none of these), is gated as rivet-chat's send is (sentToThisRepo()).
const RIVET_BIN = "rivet-rivet/bin/rivet";
const RIVET_SCRIPT = "rivet-rivet/scripts/rivet.mjs";
const RIVET_VERBS = new Set(["status set", "ask open", "ask set", "ask status", "ask close", "chat send"]);
const SENDER_TEXT = new Set(["--next", "--current", "--note", "--why", "--cause", "--prevent", "--comment"]);
const underHome = (word, tail) => {
  const home = homedir().replace(/\/+$/, "");
  return word === `~/${tail}` || (home !== "" && word === `${home}/${tail}`);
};
/** The name the line sets to rivet as the comment above says (`H`), or "". */
function rivetName(command, commands) {
  const [first] = commands;
  const [, name, bin] = /^([A-Za-z]{1,2})=(.*)$/s.exec(first && !first.words.length && first.assigns.length === 1 ? first.assigns[0] : "") ?? [];
  if (!name || !underHome(bin, RIVET_BIN) || !command.trimStart().startsWith(`${first.assigns[0]};`)) return "";
  const home = homedir().replace(/\/+$/, "");
  // Written in double quotes, where `$HOME` expands: the assignment as read has lost its quotes.
  const again = (assign) => ["$HOME", ...(home ? [home] : [])].some((at) => assign === `${name}=node ${at}/${RIVET_SCRIPT}` && command.includes(`${name}="node ${at}/${RIVET_SCRIPT}"`));
  const sets = (assign) => assign.startsWith(`${name}=`) || assign.startsWith(`${name}+=`);
  return commands.every((record, k) => k === 0 || !record.assigns.some(sets) || (!record.words.length && record.assigns.every(again))) ? name : "";
}
const setsRivet = (record, name) => name !== "" && !record.words.length && record.assigns.every((assign) => assign.startsWith(`${name}=`));
// One whole quoted word a program takes as text. In single quotes nothing expands; in double quotes a parameter
// (`$N`, `${N}`, `$?`) is data to the program, and a substitution or a subscript's arithmetic would run.
const paramOnly = ({ src, start, end }, word) => {
  const raw = src.slice(start, end);
  if (/^'[^']*'$/.test(raw)) return true;
  return /^"[^]*"$/.test(raw) && !/[`\u0000\u0001]/.test(raw + word) && !/\$[({[]|\$\w+\[|[<>]\(/.test(raw.replace(/\$\{[A-Za-z_]\w*\}/g, ""));
};
// This checkout and the one this worktree was made from: the folders whose package.json and scripts are the repo's
// own. A line's `cd` and the folder its shell starts in (the hook input's `cwd`; null when it gives none) are judged
// against them with links followed.
const HOOK_CHECKOUT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/+$/, "");
const ownRoots = () => {
  const git = join(HOOK_CHECKOUT, ".git");
  const made = statSync(git).isFile() ? /^gitdir: (\/.+)\/\.git\/worktrees\/[^/\n]+\n?$/.exec(readFileSync(git, "utf8"))?.[1] : undefined;
  return [HOOK_CHECKOUT, ...(made && existsSync(made) ? [made] : [])];
};
let shellDir = null;
/** Whether an absolute folder is one of ownRoots(); or, unless `exact`, a folder inside one with no package.json
 * between it and that root, its own included (pnpm runs the nearest one going up). */
const inOwnRoot = (dir, exact = false) => {
  if (typeof dir !== "string" || !dir.startsWith("/")) return false;
  try {
    const roots = ownRoots().map((root) => realpathSync(root));
    let at = realpathSync(dir);
    while (!exact && at !== "/" && !roots.includes(at) && !existsSync(join(at, "package.json"))) at = posix.dirname(at);
    return roots.includes(at);
  } catch {
    return false;
  }
};
/** Whether `pnpm` on this line runs this checkout's package.json: the shell starts in one of ownRoots() or a folder
 * inside one, and the line changes folder at most once, by a first `cd <absolute path>` to such a folder. In any other
 * folder, and in one inside with a package.json of its own, `pnpm work-status` is that folder's script. */
function pnpmHere(command, commands) {
  if (!inOwnRoot(shellDir)) return false;
  const moves = commands.filter(({ words }) => words.some((word) => /^(?:cd|chdir|pushd|popd)$/.test(word)));
  if (!moves.length) return true;
  const { words, spans, assigns, wrappers } = commands[0];
  if (moves.length !== 1 || moves[0] !== commands[0] || words.length !== 2 || words[0] !== "cd" || spans?.some(Boolean) || assigns.length || wrappers.length) return false;
  return /^\/[\w.\/@+-]+$/.test(words[1]) && !words[1].split("/").includes("..") && command.trimStart().startsWith(`cd ${words[1]}`) && inOwnRoot(words[1]);
}
/** A fixed sender's call: its text values ([{ k, src, start, end }]) and whether it types into a chat, or null. Every
 * other word of it is written out: plain letters, a short variable in a path (`--file $S/brief.md`), or quoted with
 * nothing to expand. `here` is pnpmHere()'s word for the line: without it pnpm is no fixed sender. */
function senderCall(record, name, here) {
  const { words, assigns, wrappers, path, spans } = record;
  if (assigns.length || wrappers.length || !spans || !words.length) return null;
  let at;
  if (path === "pnpm" && !here) return null;
  if (path === "pnpm") at = words[1] === "-s" ? 2 : 1;
  else if (underHome(path, RIVET_BIN) || (name !== "" && (path === `$${name}` || path === `\${${name}}`))) at = 1;
  else if (path === "node" && underHome(words[1] ?? "", RIVET_SCRIPT)) at = 2;
  else return null;
  if (spans.slice(0, at + 2).some(Boolean)) return null;
  const verb = `${words[at]} ${words[at + 1]}`;
  if (path === "pnpm" ? !/^work-status (?:update|set|start)$/.test(verb) : !RIVET_VERBS.has(verb)) return null;
  const chat = verb === "chat send";
  const values = [];
  for (let k = at + 2; k < words.length; k += 1) {
    if (!chat && spans[k] && !spans[k - 1] && SENDER_TEXT.has(words[k - 1])) {
      if (!paramOnly(spans[k], words[k])) return null;
      values.push({ k, ...spans[k] });
    } else if (spans[k] ? /[$`\u0000\u0001]/.test(words[k]) : !/^[A-Za-z0-9_.\/:@#=,+%~-]*$/.test(words[k].replace(SHORT_VAR, ""))) return null;
  }
  return { values, chat };
}
/** Whether a command may type a note into a chat: a sender's `chat send`, or `node` on rivet-chat, whose
 * `send --text-file <note>` and `new --prompt-file <note>` do. quotedTextOnly() and dataCuts() both read it; `sender`
 * is the command's senderCall(). With `listed`, any of fixedProgram()'s scripts counts: the merge-door cannot ask
 * that, as its lines append to a status note beside `node scripts/work-status.mjs update`, which types nothing. */
const typesNote = (record, sender, listed) => (sender ? sender.chat : record.words[0] === "node" && fixedProgram(record) && (listed || (record.words[1] ?? "").replace(/^\.\//, "") === "scripts/rivet-chat.mjs"));
// A quoted value beside a command that types: messageText(), and no line of it starts with a parameter, which may hold
// a `!` or a path's `/`.
const typedText = (text) => messageText(text) && !/^[^\S\n]*\$/m.test(text);
/** Whether a word's value is fixed as written, so the hook reads what the program is given: one whole single-quoted
 * word; one whole double-quoted word with no `$` or backtick; or bare letters with nothing to expand, split or match
 * (no `$`, backtick, glob, brace, tilde, leading `=`, or quote within the word: `~-` is the folder left behind and
 * `=ls` the path of `ls`). With `path`, a bare word may start `~/` and hold a short variable, as a sender's path does
 * (`--file $S/brief.md`): the shell expands those, so such a word stands in the line just as it reads (`typed`), with
 * no quote and no backslash (`\~/s/brief.md` and `'$S/n.md'` name another file than the note's). */
const writtenOut = ({ words, spans, typed }, k, path) => {
  const bare = /^(?!=)[A-Za-z0-9_.\/:@=,+%-]*$/;
  if (path) return typed?.[k] === true && bare.test(words[k].replace(/^~(?=\/)/, "").replace(SHORT_VAR, ""));
  const span = spans?.[k];
  if (!span) return bare.test(words[k]);
  const raw = span.src.slice(span.start, span.end);
  return raw.startsWith("'") || !/[$`\u0000\u0001]/.test(raw + words[k]);
};
/** Whether every word a command that types may type is typedText(), cut or not (`--text '!bash note'` beside a note
 * that is): each word after its script or program, but a file option's path, which is read and never typed
 * (typesOnlyNotes() holds each to a note), and the chat a rivet-chat `send` names. Every one of them, those
 * two as well, is writtenOut(): `--text "a$OLDPWD"` or `--text ?cd*.md` is whatever the shell makes of it. */
const typesText = (record) => {
  const { words } = record;
  const from = words[0] === "node" ? 2 : 1;
  const named = (words[1] ?? "").replace(/^\.\//, "") === "scripts/rivet-chat.mjs" && words[2] === "send" ? 3 : -1;
  return words.every((word, k) => {
    if (k < from) return true;
    const path = /^--[a-z-]*file$/.test(words[k - 1]);
    if (!writtenOut(record, k, path)) return false;
    return k === named || (path && /^(?!-.)[\w.\/~$@+{}-]+$/.test(word)) || typedText(word);
  });
};
/** Whether the files a line writes (`/dev/null` aside) are its whole notes, name for name: a second write to a note's
 * name is another program's text in it. */
const writesNotes = (noted) => {
  const wrote = writes.filter((to) => to !== "/dev/null").sort();
  const notes = [...noted].sort();
  return wrote.length === notes.length && wrote.every((to, k) => to === notes[k]);
};
/** Whether the commands that type on this line (`typers`: rivet-chat, a sender's `chat send`) type only what the hook
 * has read. Each file option of a call (`--text-file`, `--prompt-file`, `--ask-file`, a sender's `--file`) names, by
 * the same words typed bare, a note the line wrote whole (`noted`), and every bare `cat`
 * stands before the first call; unless the path is written out from `/`, nothing stands between the first `cat` and
 * the last call but such notes, such calls, git and gh, so no variable, home or folder changes under the name.
 * A file option's value never starts with a dash (`--text-file --stdin` reads a file named `--stdin`), but
 * `--text-file -` on a call whose own heredoc is its message (`own`); `--stdin`, typed bare, is held to the call's own
 * `< <note>`. Any other file, `-` or a `--…-file=` word is text the hook never saw: a commit's COMMIT_EDITMSG, a log,
 * another program's output.
 * A line with such a note or heredoc is read in one plain form only, where each command's redirections are its
 * record's own and nothing stands where a search of the text would find it for another's (a call copied into a
 * comment or after `:`, a note written in a subshell's folder): no comment, no group, no `$(…)` or backticks, no
 * backslash and newline outside a quoted heredoc body (bash joins `false &\<newline>&` into the `&&` that skips a `cat`); no
 * redirection but a note's own `>` (or one to `/dev/null`, typed bare) and heredoc on its bare `cat`, the heredoc of an `own` call, at most one
 * `< <note>` after a call's words, its name typed bare, and a descriptor's copy (`2>&1`); and each word of a call that starts
 * with a dash typed bare, unless it is the value after a bare `--` option that names no file (`--text "- done"`).
 * A note counts as written only where nothing can skip its `cat`: no `&&` or `||` before it in its own list, and
 * no compound's keyword or `!` at or before it (`false && cat > <note> <<'EOF'` leaves the call an older file of
 * that name). */
function typesOnlyNotes(commands, typers, noted, own) {
  const typing = new Set(typers);
  const chat = (record) => typing.has(record);
  const bare = ({ words, path }) => words.length === 1 && path === "cat";
  const ahead = commands.findLastIndex(bare) < commands.findIndex(chat);
  const still = ({ words, assigns }) => !assigns.length && /^(?:git|gh)$/.test(words[0] ?? "");
  const beside = commands.slice(commands.findIndex(bare) + 1, commands.findLastIndex(chat)).every((one) => bare(one) || chat(one) || still(one));
  const wrote = (file) => noted.includes(file) && ahead && (/^\/[\w.\/-]+$/.test(file) || beside);
  const fileOption = (word) => /^--[a-z-]*file$/.test(word ?? "");
  const marks = (record) => (record.redirects ?? []).filter(({ kind }) => kind !== "dup");
  const kinds = (record) => marks(record).map(({ kind }) => kind).sort().join(" ");
  const fromNote = (record) => kinds(record) === "read" && marks(record)[0].typed && marks(record)[0].last && wrote(marks(record)[0].word);
  const plain = () => !form.comment && !form.sub && !form.joined && !grouped && commands.reduce((n, record) => n + (record.redirects?.length ?? 0), 0) === form.redirects && commands.every((record) => {
    if (bare(record)) return kinds(record) === "doc write" && marks(record).every(({ kind, word, typed }) => kind === "doc" || noted.includes(word) || (typed && word === "/dev/null"));
    if (!chat(record)) return !marks(record).length;
    if (own.has(record)) return kinds(record) === "doc";
    return !marks(record).length || fromNote(record);
  }) && typers.every(({ words, typed }) => words.every((word, k) => !word.startsWith("-") || typed?.[k] === true || (typed?.[k - 1] === true && words[k - 1].startsWith("--") && !fileOption(words[k - 1]))));
  if ((noted.length || own.size) && !plain()) return false;
  if (noted.length && commands.some((record) => bare(record) && record.skippable)) return false;
  return commands.every((record) => !chat(record) || record.words.every((word, k) => {
    if (/^--[a-z-]*file=/.test(word)) return false;
    if (fileOption(record.words[k - 1])) {
      if (word === "-") return record.words[k - 1] === "--text-file" && own.has(record);
      return record.typed?.[k] === true && !word.startsWith("-") && wrote(word);
    }
    return word !== "--stdin" || (record.typed?.[k] === true && fromNote(record));
  }));
}

/** Whether the line passes with its quoted text cut out, as the comment above says. */
function quotedTextOnly(command, commands) {
  const rivet = rivetName(command, commands);
  const here = pnpmHere(command, commands);
  const senders = new Map(commands.map((record) => [record, senderCall(record, rivet, here)]).filter(([, call]) => call));
  if (ran || bareWrapper || defines || lookup || builtVerb(commands.filter((record) => !senders.has(record)))) return false;
  if (!commands.every((record) => senders.has(record) || setsRivet(record, rivet) || (isData(record) && quiet(record)) || fixedProgram(record))) return false;
  // A `chat send` or a rivet-chat call types its note into a chat: a note written beside one is cut only when it could
  // be typed there as text.
  const typers = commands.filter((record) => typesNote(record, senders.get(record)));
  const typed = typers.length > 0;
  if (commands.some(({ words }) => MOVERS.has(words[0]) || (words[0] === "git" && gitWords(words.slice(1))[0] === "mv"))) return false;
  if (!writes.every((to) => to === "/dev/null" || TEXT_FILE.test(to))) return false;
  // A `send` is judged by rivet-chat's registry as it is now: another rivet-chat call before it on the line (`new`,
  // `adopt`) can change which chat its name finds, so with two on the line no send's text is cut.
  const chatCalls = commands.filter(({ words }) => words[0] === "node" && (words[1] ?? "").replace(/^\.\//, "") === "scripts/rivet-chat.mjs").length;
  const cuts = [];
  const skipped = new Map(); // a record → the places of its words that are text
  for (const record of commands) {
    const said = chatCalls < 2 || messageCall(record)?.verb !== "send" ? messageValues(record) : [];
    const values = [...textValues(record), ...said, ...(senders.get(record)?.values ?? [])].filter((value) => value.src === command && (!typed || typedText(record.words[value.k])));
    if (values.length) skipped.set(record, new Set(values.map(({ k }) => k)));
    cuts.push(...values);
  }
  const bodies = new Set(); // the places in `inputs` of the heredoc bodies that are text
  const noted = []; // beside a command that types: the files a bare `cat` writes whole from a body (NOTE_OPENER, `>` alone)
  const own = new Set(); // and each call whose own heredoc is its message
  for (const doc of literal) {
    const owner = fed[doc.input];
    if (doc.src !== command || !owner || "start" in owner) continue;
    // A message read from stdin: only the pipe from it may follow (`| tail -1`), never another command. A later read
    // of the line may have made `fed` (another rule's), so the owner is found by its words, at its first place.
    const at = commands.findIndex(({ words }) => words.length === owner.words.length && words.every((w, k) => w === owner.words[k]));
    if (chatCalls < 2 && messageFromStdin(owner) && messageText(inputs[doc.input] ?? "!") && at >= 0 && commands.slice(at + 1).every((record) => record.piped)) {
      bodies.add(doc.input);
      cuts.push(doc);
      own.add(commands[at]);
      continue;
    }
    if (!isData(owner) || callsApi(owner) || !bareName(owner)) continue;
    if (owner.words[0] === "gh" && !/^(?:pr|issue)$/.test(ghWords(owner.words.slice(1))[0] ?? "")) continue;
    if (typed) {
      const opened = NOTE_OPENER.exec(command.slice(command.lastIndexOf("\n", doc.start - 2) + 1, doc.start));
      const whole = opened && !opened[0].includes(">>") && !/^\/dev(?:\/|$)/.test(opened[1] ?? opened[2]) && owner.words.length === 1 && owner.path === "cat" && !owner.assigns.length && !owner.wrappers.length;
      // A `chat send` cuts no other body; beside rivet-chat one fed to gh or git stays text, as it was.
      if ((!whole && senders.size) || !messageText(inputs[doc.input] ?? "!")) continue;
      if (whole) noted.push(opened[1] ?? opened[2]);
    }
    bodies.add(doc.input);
    cuts.push(doc);
  }
  if (!cuts.length) return false;
  const rest = without(command, cuts, "");
  // A line that types sends only what the hook has read, whatever was cut (a note, a sender's text, a commit's
  // message): every word it types is text, cut or not (typesText()), every file it writes is such a note
  // (writesNotes()), no typer is given another file (typesOnlyNotes()), and no pipe feeds the sender (an echo, an
  // append, another program's output or a sender's own may start or end a `!` line the hook never sees). Beside a
  // `chat send` that is no pipe at all; beside rivet-chat alone none up to its last call, so the pipe from that one may
  // follow (`2>&1 | tail -1`).
  const fedTo = commands.lastIndexOf(typers.at(-1));
  const pipes = typers.some((record) => senders.has(record)) ? /(?<!\|)\|(?!\|)/.test(rest) : commands.some((record, k) => k <= fedTo && record.piped);
  if (typed && (!typers.every(typesText) || !writesNotes(noted) || pipes || !typesOnlyNotes(commands, typers, noted, own))) return false;
  // Arithmetic (`$[…]`, `((…))`, a `${a[…]}` subscript) expands a single-quoted `$(…)` the read takes for data
  // (pidCalls() has the same refusal): only a plain `${NAME}` passes.
  const scan = rest.replace(/\\\n/g, "").replace(/\$\{[A-Za-z_]\w*\}/g, "");
  if (/\$\[|\(\(|\$\{|\$[=~^+#]*(?:[\w\u0080-\uffff]+|[?*@#$!-])?\[/.test(scan)) return false;
  if (mentions(scan.replace(/['"\\]/g, ""))) return false;
  if (commands.some((record) => mentions(record.words.filter((_, k) => !skipped.get(record)?.has(k)).join(" ")))) return false;
  return !fed.some((_, k) => !bodies.has(k) && mentions(inputs[k]));
}

/** gh's words with its global --repo removed: `gh -R a/b pr merge 3` → [pr, merge, 3]. */
function ghWords(args) {
  const out = [];
  for (let k = 0; k < args.length; k += 1) {
    if (args[k] === "-R" || args[k] === "--repo") k += 1;
    else if (!/^(?:-R.|--repo=)/.test(args[k])) out.push(args[k]);
  }
  return out;
}

/** git's words with its global options removed: `git -C dir commit` → [commit]. */
function gitWords(args) {
  let k = 0;
  while (k < args.length && args[k].startsWith("-")) k += /^-[Cc]$|^--(?:git-dir|work-tree|namespace)$/.test(args[k]) ? 2 : 1;
  return args.slice(k);
}

// Whether a REST call asks for PUT anywhere: `-X PUT`, `-XPUT`, `--method PUT`, `--method=PUT`, `--request PUT`. Any
// one counts, not the last: curl's `--next` starts another request with its own method.
function asksPut(args) {
  for (let k = 0; k < args.length; k += 1) {
    const joined = args[k].match(/^(?:-[A-Za-z0-9]*?X=?|--method=|--request=)(.+)$/); // `-sSXPUT`, gh's `-X=PUT` too
    if (/^(?:-[A-Za-z0-9]*X|--method|--request)$/.test(args[k]) && (args[k + 1] ?? "").toUpperCase() === "PUT") return true;
    if (joined?.[1].toUpperCase() === "PUT") return true;
  }
  return false;
}
const MERGE_PATH = /(?:^|\/)pulls\/[^/\s]+\/merge(?:[/?#]|$)/;

/** parse(), or null for a command nested past MAX_DEPTH. */
function readable(command) {
  // One read per command line: the robot rule, the hard lines and the nudges share it, so the 2-second budget is the
  // whole hook's, not one per caller.
  if (lastRead?.command === command) {
    // Another line read since (scriptsChrome() on one word) left its own; this line's come back with its commands.
    ({ inputs, fed, ran, bare: bareWrapper, lookup, writes, writeSpans, grouped, form, readsIn, looseIn, pipeAt, defines, literal, timedOut } = lastRead);
    return lastRead.commands;
  }
  const commands = read(command);
  lastRead = { command, commands, inputs, fed, ran, bare: bareWrapper, lookup, writes, writeSpans, grouped, form, readsIn, looseIn, pipeAt, defines, literal, timedOut };
  return commands;
}
let lastRead = null;
function read(command) {
  try {
    // A first read collects the line's assignments, so `-P $P` is judged by what P was set to (ownPid()). In it every
    // pgrep counts as a pattern, so a variable set from any pgrep holds one. `P+=…` appends: P is no longer a pid.
    timedOut = false;
    readLeft = MAX_READ;
    arithLeft = ARITH_LOOK;
    assigned = null;
    const first = parse(command);
    const next = new Map();
    for (const { words, assigns } of first) {
      for (const a of [...assigns, ...(/^(?:export|declare|typeset|local|readonly)$/.test(words[0]) ? words.slice(1) : [])]) {
        const [, name, append, value] = a.match(/^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/) ?? [];
        if (!name) continue;
        if (!next.has(name)) next.set(name, []);
        next.get(name).push(append ? "+=" : value); // in place: copying the list per assignment is quadratic
      }
    }
    assigned = next;
    resolved = new Map();
    readLeft = MAX_READ;
    arithLeft = ARITH_LOOK;
    inputs = [];
    fed = [];
    ran = false;
    bareWrapper = false;
    bareLeads = [];
    ansiRaw = [];
    liveTokens = [];
    lookup = false;
    grouped = false;
    form = { comment: false, sub: false, redirects: 0, skip: false, joined: false };
    readsIn = false;
    looseIn = false;
    pipeAt = Infinity;
    defines = false;
    literal = [];
    writes = [];
    writeSpans = [];
    const commands = parse(command);
    form.joined = without(command, literal.filter((doc) => doc.src === command), " ").includes("\\\n");
    return commands;
  } catch (err) {
    if (!(err instanceof TooDeep)) throw err;
    timedOut = err instanceof TooLong;
    return null;
  }
}

const HOME_WALK_REASON =
  "a `find` or `du` rooted at ~, $HOME, your home folder's full path or ~/Library walks into other apps' private data (~/Library/Containers, Group Containers, Mail, Messages, Safari), and macOS puts its app-data privacy alert in front of everything, which blocks robot Chrome's `front` until someone clears it (a disk hunt and two `find ~ -maxdepth 4 -name …` runs raised it). Root it at the folder you mean (`find ~/<folder> …`, `du -sh ~/<folder>`), prune Library (`find ~ -path ~/Library -prune -o -name X -print`; `-not -path '*/Library/*'` only hides the output, find still reads the folders), or use `find ~ -maxdepth 1`. Never click Allow. Memory: none (hard-lines hook; AGENTS.md#workspace-hygiene).";
// The folders macOS guards behind a privacy prompt (App Data for the two container folders). A walk that reaches
// inside one, from ~, ~/Library or the folder itself, raises the app-data privacy alert.
const PROTECTED = ["Library/Containers", "Library/Group Containers", "Library/Mail", "Library/Messages", "Library/Safari"];
// A root written as the home folder: ~, $HOME, ${HOME}, this user's home path or any user's home under the
// Mac's users folder (not its Shared folder), as "~" + the rest. `.`, `..` and repeated slashes resolve on the full
// path first, so `~/../<you>/Library` is still home.
function homeRoot(word) {
  const home = homedir().replace(/\/+$/, "");
  // `$HOME*` expands too (`*` ends the name), but `~*` and `$HOMEX` are other words.
  const tilde = word.match(/^(?:~(?=\/|$)|\$HOME(?![A-Za-z0-9_])|\$\{HOME\})(.*)$/s);
  if (tilde && !home) return `~${posix.normalize(`/${tilde[1]}`).replace(/\/+$/, "")}`;
  const raw = tilde ? `${home}${tilde[1]}` : word.startsWith("/") ? word : null;
  if (raw === null) return null;
  const abs = posix.normalize(raw).replace(/\/+$/, "");
  if (home && (abs === home || abs.startsWith(`${home}/`))) return `~${abs.slice(home.length)}`;
  if (home && abs.startsWith(home) && /^[*?[]/.test(abs.slice(home.length))) return "~"; // `$HOME*` matches home itself
  const user = abs.match(/^\/Users\/([^/]+)((?:\/.*)?)$/is);
  return user && user[1].toLowerCase() !== "shared" ? `~${user[2]}` : null;
}
// The words a brace list expands to (`~/{Library,x}` is ~/Library and ~/x), innermost list first. `${HOME}` is a
// name, not a list, and a `{1..9}` range stands as `*`. Past the cap the innermost lists stand as `*` and the outer
// ones still expand (`~/{Library,a/{…}}` keeps ~/Library); a word too tangled for the budget counts as ~ itself,
// which only refuses more.
const LIST = /\{[^{}]*,[^{}]*\}/g;
// The home-walk read runs after the parse's own budget, and a hook past its timeout says nothing, so every hard line
// on the command would go (a 20 KB `du ~/a/a/…` took 30 s). It gets a short budget of spent() and a size cap; past
// either, a find or du whose words name the home folder counts as a walk, which only refuses more.
const WALK_BUDGET_MS = 250;
const WALK_MAX_WORDS = 256;
const WALK_MAX_CHARS = 8192;
class WalkTooLong extends Error {}
// Past the reads' stop on the clock (spent() is Infinity) the walk was not read at all: the line is unreadable, as it
// is for any read the clock ends, and a `~` in its words is no walk.
class WalkLate extends WalkTooLong {}
let walkStop = null;
// Wider than homeRoot() on purpose: any users-folder path counts, in any case.
function namesHome(word) {
  const home = homedir().replace(/\/+$/, "").toLowerCase();
  const w = word.toLowerCase();
  // A brace list or range can spell any of these in pieces (`/{U,X}sers/…`), so it counts too.
  // `[^{}]` stops each try at the next brace, so a word of `{`s stays linear (this runs outside the clock).
  return /~|\$\{?home|\/users(?:\/|$)|\{[^{}]*(?:,|\.\.)/.test(w) || (home !== "" && w.includes(home));
}
// More stars than this in one glob is a backtracking regex (`~/****…x` ran for minutes inside one test, where no
// clock can stop it), so the read gives up and the fallback above decides. The strings tested are short (a
// protected folder, or the home folder's own Library paths), so three stars stay cheap.
const MAX_STARS = 3;
function walkTick() {
  if (walkStop === null) return;
  const used = spent();
  if (used === Infinity) throw new WalkLate();
  if (!(used < walkStop)) throw new WalkTooLong();
}
function braces(word, cap = 64, budget = { left: 512 }) {
  walkTick();
  if ((budget.left -= 1) < 0) return ["~"];
  const w = word.replace(/\$\{HOME\}/g, "$HOME").replace(/\{[^{},]*\.\.[^{},]*\}/g, "*");
  const lists = w.match(LIST) ?? [];
  if (lists.reduce((n, l) => n * l.split(",").length, 1) > cap) return braces(w.replace(LIST, "*"), cap, budget);
  const m = w.match(/^(.*)\{([^{}]*,[^{}]*)\}(.*)$/s);
  if (!m) return [w];
  return m[2].split(",").flatMap((alt) => braces(`${m[1]}${alt}${m[3]}`, cap, budget));
}
// A shell glob as a whole-string regex (* and ? stay inside one path part, [...] is a class); a glob it cannot
// read matches nothing, so a stray `[` never throws out of the hook and costs the other rules.
const NEVER = /(?!)/;
function globRegex(glob, slash = false, flags = "s") {
  walkTick();
  glob = glob.replace(/\*{2,}/g, "*");
  if ((glob.match(/\*/g) ?? []).length > MAX_STARS) throw new WalkTooLong();
  let out = "";
  for (let k = 0; k < glob.length; k += 1) {
    const c = glob[k];
    const end = c === "[" ? glob.indexOf("]", k + 2) : -1;
    if (c === "*") out += slash ? ".*" : "[^/]*";
    else if (c === "?") out += slash ? "." : "[^/]";
    else if (end > k) {
      out += `[${glob.slice(k + 1, end).replace(/^!/, "^").replace(/[\\[]/g, "\\$&")}]`;
      k = end;
    } else out += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  try {
    return new RegExp(`^${out}$`, flags);
  } catch {
    return NEVER;
  }
}
// The root reaches inside a protected folder: it is ~ or ~/Library (or a glob naming either), or a protected folder
// or anything inside one, with each leading part of a glob tried (so ~/Library/*/* counts). The Mac's disk ignores
// case. `shallow` (find -maxdepth 1, or a find that prunes Library) never goes below the root's own entries or a
// pruned Library, so ~ and ~/Library themselves are safe there.
function protectedRoot(root, shallow = false) {
  const folders = PROTECTED.map((p) => `~/${p}`.toLowerCase());
  const segs = root.toLowerCase().split("/");
  for (let i = 1; i <= segs.length; i += 1) {
    walkTick();
    const re = globRegex(segs.slice(0, i).join("/"));
    if (folders.some((p) => re.test(p))) return true;
  }
  if (shallow) return false;
  const whole = globRegex(root.toLowerCase());
  return whole.test("~") || whole.test("~/library");
}
// The find never goes into a protected folder: for each one, a `-path` / `-wholename` (or `-name`) test followed by
// `-prune` matches it or ~/Library (as find prints it, from this home). `-not -path '*/Library/*'` is not enough:
// it only hides the output, and find still reads the folders, which is what raises the prompt. A prune counts only
// at the head of the expression (after global options, `(`, `-type d` and earlier prunes joined by `-o`), where find
// is sure to run it, and never with `-depth`, which visits a folder's contents before it could prune them. A prune
// joined to the one before by `-a` (or nothing) runs only when that one matched, so it ends the head.
const FIND_SKIP = new Set(["(", "-o", "-or", "-a", "-and", "-xdev", "-mount", "-follow"]);
// Paths are tested as find prints them from `word`, the root as typed (`~/library` prints as typed, though the disk
// ignores case), so a case-sensitive -path written another way never counts.
function findPrunes(expr, word) {
  const home = homedir().replace(/\/+$/, "");
  const lit = word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home).replace(/(.)\/+$/, "$1");
  const rel = homeRoot(word)?.toLowerCase();
  if (rel !== "~" && rel !== "~/library") return false;
  // Only a root spelled plainly earns the prune: the paths below are tested as typed, and a long root that folds
  // back to ~ (`~/a/../a/..…`) made each test backtrack for seconds.
  const plain = lit.toLowerCase();
  if (home === "" || (plain !== home.toLowerCase() && plain !== `${home.toLowerCase()}/library`)) return false;
  const under = (p) => (rel === "~" ? `${lit}/${p}` : `${lit}${p.slice("Library".length)}`);
  const tests = [];
  let needOr = false; // after a prune, only `-o` may come before the next
  for (let k = 0; k < expr.length; ) {
    const m = expr[k].match(/^-(i?)(path|wholename|name)$/);
    // `-o` only straight after a prune: `-type d -o -path ~/Library -prune` matches every folder first.
    const or = expr[k] === "-o" || expr[k] === "-or";
    if (needOr !== or) break;
    if (or) {
      needOr = false;
      k += 1;
    } else if (m && k + 2 < expr.length && expr[k + 2] === "-prune") {
      needOr = true;
      // The shell expands a leading ~ or $HOME; any other pattern reaches find as written.
      const value = m[2] === "name" ? expr[k + 1] : expr[k + 1].replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
      tests.push({ re: globRegex(value, m[2] !== "name", m[1] ? "is" : "s"), name: m[2] === "name" });
      k += 3;
    } else if (expr[k] === "-maxdepth" || expr[k] === "-mindepth" || (expr[k] === "-type" && expr[k + 1] === "d")) k += 2;
    else if (FIND_SKIP.has(expr[k])) k += 1;
    else break;
  }
  const hit = (path) => tests.some(({ re, name }) => re.test(name ? path.slice(path.lastIndexOf("/") + 1) : path));
  return PROTECTED.every((p) => hit(under("Library")) || hit(under(p)));
}
// find's expression with each -exec / -execdir / -ok / -okdir command (through its `;` or `+`) taken out, so the
// words of a command it runs are never read as find's own. The `-exec` word itself stays, so a prune after it is
// not at the head.
function findExpression(words) {
  const out = [];
  for (let k = 0; k < words.length; k += 1) {
    out.push(words[k]);
    if (/^-(?:exec|execdir|ok|okdir)$/.test(words[k]))
      while (k < words.length && words[k] !== ";" && words[k] !== "+") k += 1; // stops on the `;` or `+`
  }
  return out;
}
/** `find` or `du` whose root walks into a protected folder (see PROTECTED); narrow by design. */
function walksHome(head, args) {
  if (head !== "find" && head !== "du") return false;
  const roots = [];
  let shallow = () => false;
  let max = "";
  if (head === "find") {
    let k = 0;
    let depthFirst = false; // BSD find's lead `-d` is `-depth`, which visits a folder's contents before any prune
    for (; k < args.length; k += 1) {
      const a = args[k];
      if (a === "--") {
        k += 1;
        break;
      }
      const lead = a.match(/^-([HLPEXdsx]*)(f?)(.*)$/s); // bundled leads, `-f` last with its path attached or next
      if (!lead || a === "-" || (!lead[2] && lead[3])) break;
      depthFirst ||= lead[1].includes("d");
      if (lead[2] && lead[3]) roots.push(lead[3]);
      else if (lead[2] && k + 1 < args.length) roots.push(args[(k += 1)]);
    }
    for (; k < args.length && !/^[-(!)]/.test(args[k]); k += 1) roots.push(args[k]);
    const expr = findExpression(args.slice(k));
    // A flag's value, "" when absent, "?" when the word stands twice (one may be another test's operand).
    const at = (flag) => {
      const i = expr.indexOf(flag);
      if (i < 0) return "";
      return i === expr.lastIndexOf(flag) ? expr[i + 1] ?? "" : "?";
    };
    // A command find runs on what it finds (`find ~ -maxdepth 1 -exec du -sh {} +`) may walk each one, the root
    // itself included (the root is no pruned folder), so it gets neither the depth nor the prune exemption.
    const runs = expr.some((w) => /^-(?:exec|execdir|ok|okdir)$/.test(w));
    max = runs ? "" : at("-maxdepth");
    const min = at("-mindepth");
    // -maxdepth 1 lists the roots' own entries, and a prune at the head stops at Library: either is safe from ~ or
    // ~/Library, never from inside a protected folder. A -mindepth past Library's own depth (1 from ~, 0 from
    // ~/Library) skips the test that would prune it.
    const canPrune = (r) => {
      const deep = homeRoot(r)?.toLowerCase() === "~" ? 1 : 0;
      return !depthFirst && !expr.includes("-depth") && (min === "" || (/^\d+$/.test(min) && Number(min) <= deep));
    };
    shallow = (r) => !runs && (max === "1" || (canPrune(r) && findPrunes(expr, r)));
  } else {
    const end = args.indexOf("--");
    const opts = end < 0 ? args : args.slice(0, end);
    for (let k = 0; k < opts.length; k += 1) {
      if (/^-[BdIt]$/.test(opts[k])) k += 1; // BSD du's options that take a value (-I's mask included)
      else if (!opts[k].startsWith("-")) roots.push(opts[k]);
    }
    if (end >= 0) roots.push(...args.slice(end + 1));
  }
  // A glob root is read by the shell before find starts (`~/Library/Messages/*` lists Messages), so no prune makes it
  // safe. It is judged up to each glob part (what the shell lists there, before any later `..` could hide it) and
  // whole (where a `..` after the glob lands). With -maxdepth 0 and the glob only in the last part, only the folder
  // it lists is read (`~/*` reads ~ alone); -maxdepth 0 keeps a plain root from being read at all. Braces are
  // expanded first (`~/{Library,x}` is ~/Library).
  const judged = (word) => {
    const root = homeRoot(word);
    return root !== null && protectedRoot(root);
  };
  return roots.flatMap((r) => braces(r)).some((r) => {
    const parts = r.split("/");
    const g = parts.findIndex((p) => /[*?[]/.test(p));
    if (g < 0) {
      const root = homeRoot(r);
      return root !== null && max !== "0" && protectedRoot(root, shallow(r));
    }
    if (max === "0" && g === parts.length - 1 && g > 0) {
      const listed = homeRoot(parts.slice(0, g).join("/"));
      return listed !== null && protectedRoot(listed, true);
    }
    const prefixes = parts.flatMap((p, i) => (/[*?[]/.test(p) ? [parts.slice(0, i + 1).join("/")] : []));
    return prefixes.some(judged) || judged(r);
  });
}

// A `for` or `select` loop's words: its variables (`for f in`, zsh's `for k v in`), then `in`, then the word list.
// `listAt(words)` is the list's first index, or -1 when the words are no such loop (`for ((…))`, zsh's `for f (…)`).
const LOOP_VAR = /^[A-Za-z_]\w*$/;
function listAt(words) {
  const k = words.findIndex((w) => !LEADING.has(w));
  if (k < 0 || (words[k] !== "for" && words[k] !== "select")) return -1;
  const at = words.indexOf("in", k + 2);
  return at > k + 1 && words.slice(k + 1, at).every((w) => LOOP_VAR.test(w)) ? at + 1 : -1;
}
// The words being read are a loop's word list: its variables and `in` are read already.
const loopList = (words) => listAt(words) >= 0;
// The `)` closing the `(` at `at` in a loop's word list when the group is a plain zsh glob qualifier or zsh/extglob
// group: no blank, quote, `$`, backtick, backslash, nested paren, brace, bracket (a `[n,m]` qualifier's numbers are
// arithmetic, which runs `$(…)`), `;`, `&`, `<` or `>`. A group zsh may read
// as qualifiers (any with no `|`, wherever it stands, since an expansion after it may come out empty and `~` is a
// qualifier delimiter while extendedglob is off; or a `(#…)` flag group) also holds no `e` and no `+` but before a
// digit (`*(m+7)`): zsh's `e:…:` and `+cmd` qualifiers run code. Else -1, and the `(` opens a group as it does
// outside a loop's list.
function listGroup(src, at) {
  const close = src.indexOf(")", at + 1);
  if (close <= at) return -1;
  const body = src.slice(at + 1, close);
  if (!/^[^\s'"`$()\\;&<>{}[\]]*$/.test(body)) return -1;
  const qualifiers = body.startsWith("#") || !body.includes("|");
  return qualifiers && /e|\+(?!\d)/.test(body) ? -1 : close;
}
// Programs that run no word they are given and read no code from a pipe, stdin or a file: a loop variable given to
// one is data. Every other program may run one (a runner, an interpreter, a shell, a tool with a hook, a plugin or
// a config, `rg --pre`). LOOP_READS write no file either; the rest of LOOP_PLAIN may.
const LOOP_READS = new Set([
  "echo", ":", "true", "false", "sleep", "cd", "pwd", "pushd", "popd", "ls", "cat", "head", "tail", "wc", "grep",
  "egrep", "fgrep", "cut", "tr", "paste", "column", "comm", "diff", "cmp", "stat", "file", "du", "df", "basename",
  "dirname", "realpath", "readlink", "jq", "nl", "fold", "rev", "od", "hexdump", "strings", "date", "shasum",
  "sha256sum", "md5", "md5sum",
]);
// uniq and ffprobe run nothing and read no code either; each may write one file of its own output (`uniq in out`,
// `ffprobe -o`).
const LOOP_PLAIN = new Set([
  ...LOOP_READS, "mkdir", "rmdir", "rm", "cp", "mv", "ln", "touch", "chmod", "chown", "chgrp", "truncate", "gzip", "zcat",
  "bzip2", "xz", "curl", "tee", "uniq", "ffprobe",
]);
// Shell words that set up something a later command runs or reads (a name's meaning, an option, a trap, the shell's
// own input or output), read a variable by its name, run their words in this shell, or start a program that outlives
// its own command. A statement naming one is never read apart from the rest of the line.
const LOOP_STATEFUL = new RegExp(
  "^(?:" +
    [
      "eval|source|\\.|alias|unalias|trap|exec|command|builtin|autoload|functions|function|zmodload|emulate|setopt",
      "unsetopt|set|export|typeset|declare|local|readonly|integer|float|hash|rehash|enable|disable|zle|bindkey|zstyle",
      "zcompile|zformat|strftime|zparseopts|zargs|sched|coproc|zpty|sysopen|ztcp|zsocket|fc|vared|getopts|read|let|unset|noglob",
      "sudo|doas|tmux|screen|at|batch|crontab|launchctl|nohup|setsid|disown|bg|fg|open|xdg-open|osascript|automator",
      "shortcuts|systemd-run|daemon|daemonize|start-stop-daemon|pm2|forever|docker|podman|nerdctl|kubectl|pueue|nq|tsp",
      "sem|parallel|emacsclient|entr|watchexec|nodemon|ssh|mosh|mkfifo",
    ].join("|") +
    ")$",
);
// Shell words that may set a name they are given (`read x`, `getln x`, `pcre_match -v x`, `stat -A x` once zsh/stat
// is loaded), run their words (`eval`), or define what a later word means.
const HOME_SETTERS =
  /^(?:read|vared|getopts|getln|mapfile|readarray|typeset|declare|local|private|export|readonly|integer|float|unset|let|set|zparseopts|zstyle|zformat|strftime|sysread|sysopen|zstat|stat|zselect|zpty|zsystem|zgetattr|zlistattr|zcurses|ztie|pcre_match|eval|source|\.|builtin|command|zmodload|autoload|alias|function|functions|trap|emulate|zle|sched|zargs)$/;
// zsh builtins that may read a word as arithmetic (a test's `-eq` or `-t`, `printf '%d'` or `%*s`, `return n`) or
// as a name with a subscript (`-v`), and arithmetic runs `$(…)` in a subscript, also one held in a variable's value
// (`x='a[$(…)]'; (( x ))`). test and printf pass only in forms that read no arithmetic; the rest with numbers alone.
const LOOP_MATH = new Set(["print", "printf", "test", "[", "[[", "return", "exit", "logout", "bye", "break", "continue", "wait", "shift", "kill", "umask", "ulimit", "limit", "unlimit"]);
// test's operators that read no arithmetic: file and string tests.
const TEST_OPS = /^(?:-[abcdefghknoprsuwxzLOGNS]|-nt|-ot|-ef)$/;
// sort's flags that name no output file and no program (a long one written out in full: sort takes any prefix).
// A hyphen is a separator like any other, joined (`-t-`) or as the word after a bare `-t` (sortDash()).
const sortDash = (w, k, rest) => w === "-" && rest[k - 1] === "-t";
const SORT_SAFE = /^(?:-[bcdfghiMnrRsuVz]+|-k[\w.,]*|-t(?:[^-]*|-)|--(?:numeric-sort|reverse|unique|ignore-case|ignore-leading-blanks|human-numeric-sort|version-sort|general-numeric-sort|month-sort|stable|check|dictionary-order|zero-terminated|key=.+|field-separator=.+))$/;
// Programs that put a runnable file in place: a later plain name may run it from a directory on the PATH.
// GNU's g-named ones (`gcp`, `gln`), archive tools that keep a file's modes, and link count too.
const COPIERS =
  /^(?:g?(?:cp|mv|ln|link|install|tee|dd|split|csplit|tar)|rsync|ditto|chmod|gchmod|pax|cpio|scp|unzip|patch|wget|curl|bsdtar|zip|7zz?|7za|xar|jar|aa|hdiutil|gunzip|bunzip2|unxz|unzstd|unlzma|unlz4|uncompress|arch|script|sandbox-exec)$/;
// git's commands that write nothing a later command may run.
const GIT_READS = /^(?:status|log|show|diff|rev-parse|ls-files|ls-tree|describe|blame|shortlog|cat-file|branch|fetch)$/;
// Those of them that read every word after their `--` as a path (fetch reads a remote there, branch a name).
const GIT_PATHS = /^(?:status|log|show|diff|ls-files|ls-tree|blame|shortlog)$/;
// Programs that may run a word, a pipe or a file they are given as a program or as code: runners and wrappers,
// shells, interpreters and build tools, editors and pagers, zsh builtins that set names or functions, database and
// calculator shells. A loop variable given to one of these is not taken for data; one given to any other program
// named plainly is (`sips -g pixelWidth "$f"`, `ffmpeg -i "$f" …`, `unzip -o "$f"`).
const LOOP_RUNNERS = new RegExp(
  "^(?:" +
    [
      "eval|exec|command|builtin|source|\\.|su|sudo|doas|env|xargs|gxargs|parallel|sem|nohup|time|timeout|gtimeout",
      "nice|renice|ionice|stdbuf|unbuffer|flock|sched|arch|caffeinate|sandbox-exec|coproc|noglob|nocorrect|repeat",
      "trap|script|expect|tmux|screen|at|batch|watch|ssh|scp|sftp|rsync|mosh|open|xdg-open|osascript|automator",
      "shortcuts|launchctl|xcrun|chroot|nsenter|unshare|setsid|runuser|sg|newgrp|systemd-run|docker|podman|nerdctl",
      "kubectl|lima|limactl|colima|orb|orbctl|vagrant|multipass|fly|flyctl|heroku|gcloud|aws|az|lldb|gdb|dtrace|dtruss",
      "strace|ltrace|valgrind|perf|hyperfine|entr|watchexec|nodemon|concurrently|npm-run-all|run-s|run-p|turbo|nx|lerna",
      "make|gmake|bmake|cmake|ninja|just|rake|gradle|gradlew|mvn|ant|cargo|go|java|deno|bun|tsx|ts-node|esno|vite-node",
      "uv|uvx|pipx|pip\\d*(?:\\.\\d+)?|poetry|pdm|hatch|bundle|bundler|gem|brew|asdf|mise|rbenv|pyenv|nvm|fnm|volta",
      "direnv|op|doppler|aws-vault|retry|pueue|nq|tsp|firejail|taskset|chrt|numactl|cpulimit|trickle|rlwrap|faketime",
      "fakeroot|proxychains4?|torsocks|xvfb-run|dbus-run-session|ssh-agent|gh|git|crontab|defaults|security",
      "vim?|nvim|view|ex|ed|emacs|emacsclient|nano|pico|less|more|most|man|sqlite3|psql|mysql|redis-cli|mongosh|dc|bc",
      "m4|tclsh|wish|rscript|r|julia|php|lua|csh|tcsh|fish|mksh|yash|busybox|toybox|alias|unalias|functions",
      "autoload|zmodload|emulate|export|typeset|declare|local|readonly|integer|float|set|setopt|unsetopt|zle|bindkey",
      "hash|enable|disable|fc|zargs|zstyle|zcompile|zparseopts|zformat|strftime|vared|getopts|read|let|printf|print|sed|g?sed|[gmn]?awk",
      "find|gfind|fd|rg|sort|npx|pnpx|bunx|npm|pnpm|yarn|corepack|node|swift",
      "genv|gnohup|gnice|gstdbuf|gchroot|gtime|gflock|apply|lockf|taskpolicy|leaks|malloc_history|xctrace|instruments",
      "cross-env|env-cmd|dotenv|c8|nyc|chronic|ifne|pkexec|chpst|setpriv|prlimit|cgexec|dotnet|mono|wine|zip|gzexe",
      "rustup|conda|mamba|micromamba|pipenv|pm2|forever|nodenv|jenv|goenv|rbenv|pixi|rye|ccache|sccache|distcc",
      "reattach-to-user-namespace|envchain|cross-env-shell|dotenvx|infisical|sops|firebase|nix|nix-shell|scan-build",
      "fzf|socat|sshpass|pee|mispipe|lckdo|bwrap|xcodebuild|pwsh|elixir|erl|escript|installer|start-server-and-test",
      "onchange|tsc-watch|chokidar|concurrently|wait-on",
    ].join("|") +
    ")$",
);
// A flag whose value may be a program, code or a file of code (`--pre`, `--exec`, `-e`, `-c`, `-x`): a built word as
// its value, or joined to any flag (`--x="$f"`), is not taken for data.
const LOOP_CODE_FLAG =
  /^-(?:-?[\w-]*(?:exec|command|cmd|program|prog|shell|pager|editor|hook|plugin|require|import|load|eval|script|filter|wrapper|interp|rsh|ssh|proxy|helper|askpass|config|rcfile|init|module|pre|post|use|run|with|compiler|launcher|tool|cc|preview|bind|become|success|fail)[\w-]*|[A-Za-z\d]*[ecxXIFSLEB][A-Za-z\d]*)$/;
// Long options a program may take by any unique prefix (`--to-com` for `--to-command`): a part of the flag's name
// that starts one of LOOP_CODE_FLAG's words is read as that word.
const LOOP_CODE_WORDS =
  "exec command cmd program prog shell pager editor hook plugin require import load eval script filter wrapper interp rsh ssh proxy helper askpass config rcfile init module pre post use run with compiler launcher tool preview bind become success fail".split(" ");
const codeFlag = (w) =>
  LOOP_CODE_FLAG.test(w) || (/^--[a-z]/i.test(w) && w.slice(2).split(/[-_]/).some((p) => p.length > 1 && LOOP_CODE_WORDS.some((k) => k.startsWith(p.toLowerCase()))));
// Package-manager subcommands that run a word or a script by name, run in each workspace, install or link a package
// (its own scripts and bins), a package's own creator, or set a config or script a later run reads.
const NPM_RUNS =
  /^(?:exec|x|dlx|create|init|innit|explore|config|c|set|get|env|run|run-script|rs|r|rum|urn|dev|recursive|m|multi|workspace|workspaces|w|add|a|install|i|in|ins|inst|insta|instal|isnt|isnta|isntal|isntall|install-clean|ci|clean-install|ic|sit|install-test|it|install-ci-test|cit|link|ln|unlink|update|udpate|up|upgrade|rebuild|rb|pkg|set-script|patch|patch-commit|import|global|g|pack|publish|why|node|setup|plugin|plugins|constraints|pm)$/;
// npm subcommands that read and print, or run a package's own script with the words as its data. npm takes any
// unique prefix of a subcommand, so any other npm subcommand given a built word is refused.
const NPM_READS = /^(?:test|t|tst|start|stop|restart|ls|list|ll|la|view|v|info|show|outdated|audit|doctor|explain|fund|query|prefix|root|search)$/;
// A package script run by name: the words after it are the script's, read like any program's.
const NPM_SCRIPTS = /^(?:test|t|tst|start|stop|restart)$/;
// Python modules that read a file the loop names as tests or code to check, and run no word as a program.
const PY_MODULES = /^(?:unittest|pytest|py_compile|compileall|json\.tool|tabnanny|doctest)$/;
// Names of the environment's a program may read as a program, a folder to run or load from, or its options.
const ENV_PROGRAM =
  /^(?:NULLCMD|READNULLCMD|STTY|FCEDIT|TMOUT|PERIOD|POSTEDIT|TIMEFMT|SPROMPT|R?PROMPT\w*|TERM\w*|MAIL\w*|HIST\w*|(?:BASH|ZSH|COMP)\w*|\w*_CMDS?|PATH|HOME|TMPDIR|TMP|TEMP|SHELL|PAGER|MANPAGER|EDITOR|VISUAL|BROWSER|TERMINAL|ENV|BASH_ENV|ZDOTDIR|IFS|CDPATH|FPATH|PROMPT_COMMAND|PS\d|CC|CXX|LD|AR|CFLAGS|LDFLAGS|ALL_PROXY|HTTPS?_PROXY|(?:GIT|LESS|LD|DYLD|NODE|NPM|PNPM|YARN|BUN|DENO|PYTHON|PERL|RUBY|GEM|BUNDLE|SSH|SUDO|XDG|MAKE|DOCKER|CURL|JAVA|CARGO|RUST|GO|CLAUDE|HOMEBREW)\w*|\w*_(?:ASKPASS|COMMAND|EDITOR|PAGER|SHELL|PATH|HOME|DIR|OPTIONS|OPTS|HOOKS?|PROGRAM|CMD))$/;
// Programs that read a script file: given the loop's own variable alone, they read the list word as a script.
const LOOP_SCRIPTS = /^(?:source|\.|node|swift|osascript|expect|(?:python|perl|ruby|php|lua|tclsh)[\d.]*)$/;
// zsh parameters with a meaning of their own (a lookup path, a hook, a function or command table, a prompt).
const ZSH_SPECIAL = /^(?:path|fpath|cdpath|manpath|module_path|mailpath|psvar|prompt|rprompt|ps\d|options|commands|functions|aliases|galiases|saliases|builtins|reswords|nameddirs|userdirs|parameters|widgets|watch|histchars|signals|\w+_functions|dis_\w+)$/;

/**
 * The line read again for glob-name alone, with `names` on: { records, opaque, split, bare, flow, defines }, or null
 * past the read's limits. The shared read's state (readable()) comes back as it was, so no other rule sees this one.
 */
function nameRecords(command) {
  const saved = { assigned, resolved, readLeft, arithLeft };
  // The shared read comes back as it was kept, with no third read for the clock to stop: read() makes its lists anew
  // after a first pass, so that pass is handed lists of its own here and nothing the shared read left is written to.
  const kept = lastRead?.command === command ? lastRead : null;
  if (kept) {
    inputs = [];
    fed = [];
    literal = [];
    writes = [];
    writeSpans = [];
    form = { comment: false, sub: false, redirects: 0, skip: false, joined: false };
    resolved = new Map();
  }
  names = true;
  opaque = false;
  split = false;
  try {
    const records = read(command);
    return records && { records, opaque, split, bare: bareWrapper, flow, defines, pipeAt };
  } finally {
    namesTimedOut = timedOut;
    names = false;
    opaque = false;
    split = false;
    ({ assigned, resolved, readLeft, arithLeft } = saved);
    lastRead = kept;
    // With no shared read kept the line is read again, and only the clock stops that: the shared state is then half
    // a line's, and no rule after this one may judge by it.
    if (!readable(command)) throw new TooLong();
  }
}
let namesTimedOut = false; // nameRecords()' own read ended on TooLong

/**
 * A command name's characters the shell globs. A `${…}`'s removal pattern (`#`, `##`, `%`, `%%`), `?` message or
 * offset drops out; its `-`, `=` or `+` word is read in turn; any other form (`${x/a/b}`, `${x^^}`) counts whole.
 * Nested words past MAX_DEPTH throw, and glob-name refuses.
 */
function literalName(text, depth = 0) {
  if (depth > MAX_DEPTH) throw new TooDeep();
  let out = "";
  for (let k = 0; k < text.length; ) {
    if (!text.startsWith("${", k)) {
      out += text[k];
      k += 1;
      continue;
    }
    let open = 1;
    let j = k + 2;
    for (; j < text.length && open; j += 1) {
      if (text.startsWith("${", j)) {
        open += 1;
        j += 1;
      } else if (text[j] === "}") open -= 1;
    }
    const inner = text.slice(k + 2, open ? j : j - 1);
    const param = inner.match(/^[#!]?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])(?:\[[^\]]*\])?/);
    const rest = param ? inner.slice(param[0].length) : null;
    const word = rest === null ? null : rest.match(/^:?[-=+]/);
    if (rest === null || open) out += inner; // not a parameter's shape, or never closed: every character counts
    else if (word) out += literalName(rest.slice(word[0].length), depth + 1);
    else if (!/^(?:##?|%%?|:?\?|:[\s\d(]|$)/.test(rest)) out += rest;
    k = j;
  }
  return out;
}

/** The command line's hard-line breaches: [{ rule, reason }]. */
function breaches(command) {
  const found = new Map();
  const add = (rule, reason) => found.set(rule, reason);
  const commands = readable(command);
  if (!commands) return [{ rule: "unreadable", reason: timedOut ? TIME_REASON : DEEP_REASON }];
  // Past the one wall ceiling nothing more is read: what is decided stays, and the line is unreadable for the rest.
  const late = () => Date.now() > WALL_STOP;
  let stopped = false;
  for (const { words, wrappers, from } of commands) {
    const [head, ...args] = words;
    if (head === "killall") add("pattern-kill", KILL_REASON);
    if (head === "pkill" && (wrappers.includes("xargs") || !onlyOwnChildren(args))) add("pattern-kill", KILL_REASON);
    if (head === "kill") {
      const upstream = [];
      // A finder upstream writes what its actions print (`find . -exec pgrep -f node ';' | xargs kill`); its `actions`
      // already hold every record read inside them.
      for (let up = wrappers.includes("xargs") ? from : null; up; up = up.from) {
        upstream.push(up);
        for (const action of up.actions ?? []) upstream.push(action);
        for (const script of up.fedTo ?? []) for (const fedRecord of script) upstream.push(fedRecord);
      }
      if (args.some((a) => a.includes(PGREP)) || upstream.some((up) => namesByPattern(up) || up.words[0] === "ps"))
        add("pattern-kill", KILL_REASON);
    }
    // Past the ceiling only the kill read above goes on, for every command: it is the rule shadow mode refuses by,
    // and it reads no more than a command's own words and the pipe before it.
    stopped ||= late();
    if (stopped) continue;

    // A parse it cannot finish is no breach: it must never throw past the other rules.
    let walks = false;
    if ((head === "find" || head === "du") && (args.length > WALK_MAX_WORDS || args.join(" ").length > WALK_MAX_CHARS))
      walks = args.some(namesHome);
    else
      try {
        if (walkStop === null) walkStop = spent() + WALK_BUDGET_MS; // one budget for the whole line
        walks = walksHome(head, args);
      } catch (err) {
        if (err instanceof WalkLate && args.some(namesHome)) add("unreadable", TIME_REASON);
        else walks = err instanceof WalkTooLong && args.some(namesHome);
      }
    if (walks) add("home-walk", HOME_WALK_REASON);

    if (head === "gh") {
      const [sub, verb] = ghWords(args);
      if (sub === "pr" && verb === "merge") add("merge-door", mergeReason());
      // gh finds its command past options (`gh pr --body x merge 42` is the merge command): after an option, any
      // word `merge` counts.
      if (sub === "pr" && /^-/.test(verb ?? "") && args.some((a) => a.toLowerCase() === "merge")) add("merge-door", mergeReason());
      if (sub === "api" && asksPut(args) && args.some((a) => MERGE_PATH.test(a))) add("merge-door", mergeReason());
      if (sub === "api" && args.some((a) => /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/.test(a)))
        add("merge-door", mergeReason());
    }
    if (head === "curl" && asksPut(args) && args.some((a) => MERGE_PATH.test(a))) add("merge-door", mergeReason());

    if (head === "docker") {
      const plain = [];
      for (let k = 0; k < args.length; k += 1) {
        if (/^(?:-c|--context|-H|--host|--config|-l|--log-level)$/.test(args[k])) k += 1;
        else if (!args[k].startsWith("-")) plain.push(args[k]);
      }
      if (/^(?:volume|system)$/.test(plain[0] ?? "") && plain[1] === "prune") add("docker-prune", PRUNE_REASON);
    }
  }
  if (stopped) add("unreadable", TIME_REASON);
  if (!found.has("merge-door")) {
    if (stopped || late()) add("unreadable", TIME_REASON);
    else if (mergeUnresolved(command, commands) && !quotedTextOnly(command, commands)) add("merge-door", `${mergeReason()} ${UNRESOLVED_REASON}`);
  }
  return [...found].map(([rule, reason]) => ({ rule, reason }));
}

const SHELL_CHANGES = /[$`{}*?[\]\u0000\u0001]/;
// Plain data for the pid rule: commands that never run their words as a program, called by their bare name
// (`/tmp/x/grep` could be anything) with no wrapper or assignment, and no bare `{` or `}` word (a function body).
// printf never with -v; rg never with --pre. git and gh with every word written out; git only with `-C`, `-P` or
// `--no-pager` before the subcommand, no --ext-diff or --textconv, and none of grep's `-O`/`--open-files-in-pager`
// (any abbreviation, any short bundle) before a `--`.
const PID_DATA = new Set(["grep", "egrep", "fgrep", "rg", "cat", "echo", "printf", "head", "tail", "wc", "ls", "cd", "jq", "diff", "tee", "mkdir"]);
const PID_GIT = new Set(["commit", "log", "show", "diff", "status", "add", "grep"]);
const PID_GH = new Set(["pr", "issue", "search", "run", "api"]);
// Plain data too, for fixedProgram(): cut, tr and pwd run and write nothing; date only prints (no word but a format,
// -u, -R, -I… or a -v shift: `-s`, `-f`, `-r` and a new date set the clock or read a file); sed only as
// `sed -n 1,5p <file>…`, digits alone (`1,$p` unquoted is a variable to the shell, and the read keeps no quotes),
// writing to no file; git push and ls-remote to the remote named `origin`, and rev-parse, with no global option
// before the subcommand, the flags below and plain refs (no forced `+ref`, no `:ref` deletion, no URL or `ext::` remote).
const PID_PLAIN = new Set(["cut", "tr"]);
const DATE_WORD = /^(?:\+.*|-[uR]+|-I(?:date|hours|minutes|seconds|ns)?|-v[+-]?\d+[ymwdHMS])$/s;
const GIT_REF = /^(?!0+(?::|$))\w[\w./-]*(?::\w[\w./-]*)?$/; // an all-zero object name deletes the ref
const GIT_REMOTE_FLAGS = {
  push: new Set(["-u", "--set-upstream", "-q", "--quiet"]),
  "ls-remote": new Set(["-q", "--quiet", "--heads", "--tags"]),
  "rev-parse": new Set(["--short", "--verify", "--abbrev-ref", "--show-toplevel", "-q", "--quiet"]),
};
function plainAlone({ words, assigns, wrappers, path }) {
  if (wrappers.length || assigns.length || !words.length || path !== words[0]) return false;
  const [head, ...args] = words;
  if (args.some((arg) => arg === "{" || arg === "}")) return false;
  if (PID_PLAIN.has(head)) return true;
  if (args.some((arg) => SHELL_CHANGES.test(arg))) return false;
  if (head === "pwd") return args.every((arg) => /^-[LP]$/.test(arg));
  if (head === "date") return args.every((arg) => DATE_WORD.test(arg));
  if (head === "sed") return args.length > 2 && args[0] === "-n" && /^\d+(?:,\d+)?p$/.test(args[1]) && args.slice(2).every((arg) => arg && !arg.startsWith("-"));
  if (head !== "git") return false;
  const [sub, ...rest] = args;
  const flags = Object.hasOwn(GIT_REMOTE_FLAGS, sub ?? "") ? GIT_REMOTE_FLAGS[sub] : null;
  if (!flags) return false;
  const start = rest.findIndex((arg) => !flags.has(arg));
  const plain = start < 0 ? [] : rest.slice(start);
  if (!plain.every((arg) => GIT_REF.test(arg))) return false;
  if (sub === "rev-parse") return true;
  return plain[0] === "origin" && (sub === "ls-remote" || plain.length > 1);
}
function pidData({ words, assigns, wrappers, path }) {
  if (wrappers.length || assigns.length || !words.length || path !== words[0]) return false;
  const [head, ...args] = words;
  // `function ls { kill …; }` reads as `ls` with the body for words.
  if (args.some((arg) => arg === "{" || arg === "}")) return false;
  // A word the shell still changes (a substitution, a variable, a brace or a glob) may become an option:
  // `git grep --{,}open-files-in-pager=…`, `rg {--pre=sh,-n}`, `printf {-v,x}`.
  const changes = (arg) => SHELL_CHANGES.test(arg);
  // Every option is read wherever it stands: `git grep -e -- -O…` takes `--` as a pattern, not as the end of options.
  // rg runs `--pre` and `--hostname-bin` programs.
  if (head === "rg") return !args.some((arg) => changes(arg) || /^--(?:pre(?:=|$)|hostname)/.test(arg));
  if (head === "printf") return !changes(args[0] ?? "") && !/^-[^-]*v/.test(args[0] ?? ""); // `printf -v x …` assigns
  if (PID_DATA.has(head)) return true;
  // git and gh run their config's programs (pager, editor, external diff): every word written out.
  if (args.some(changes)) return false;
  if (head === "git") {
    const sub = gitWords(args);
    const globals = args.slice(0, args.length - sub.length);
    for (let k = 0; k < globals.length; k += 1) {
      if (globals[k] === "-C") k += 1;
      else if (globals[k] !== "-P" && globals[k] !== "--no-pager") return false;
    }
    // grep's -O in any short bundle, --open-files-in-pager by any prefix (`--o` alone is ambiguous, refused too).
    if (sub[0] === "grep" && sub.some((arg) => /^-[^-]*O|^--op|^--o(?:=|$)/.test(arg))) return false;
    // --output (any prefix) writes a file, --ext-diff and --textconv run config's programs.
    return PID_GIT.has(sub[0]) && !sub.some((arg) => /^--(?:upload-pack|receive-pack|exec|ext-diff|textconv|ou)|^--o(?:=|$)/.test(arg));
  }
  if (head !== "gh") return false;
  const [sub, verb] = ghWords(args);
  // gh's own commands, never one that writes the tree or files (`pr checkout`, `run download`, `issue develop`). Its
  // editor (`-e`) is read where the line's stdin is known.
  return PID_GH.has(sub) && !["checkout", "download", "develop"].includes(verb);
}
// A pid a chat started and saved: a number, `$$`, `$!` or a variable holding one. Not 0 or 1 (init: every process
// on this machine) and not `$PPID`, whose children are the other shells of the agent or terminal that started this one.
// A variable set on the same line must hold such a pid too (or a plain `$(…)`, e.g. a pid file read); one set
// elsewhere is trusted, as a number is: the text cannot tell whose it is.
const OWN_PID = /^(?!0*1?$)(?:\d+|\$\$|\$!|\$(?!\{?PPID\}?$)\{?\w+\}?)$/;
let assigned = null;
let resolved = new Map(); // each name judged once (a cycle or a chain past 64 is no pid)
function ownPid(word, depth = 0) {
  if (!OWN_PID.test(word)) return false;
  const name = word.match(/^\$\{?(\w+)\}?$/)?.[1];
  if (!name || !assigned?.has(name)) return true;
  if (!resolved.has(name)) {
    resolved.set(name, false);
    resolved.set(name, depth < 64 && assigned.get(name).every((value) => value === SUB || ownPid(value, depth + 1)));
  }
  return resolved.get(name);
}

// A pgrep whose output names processes by pattern; `pgrep -P <own pid>` lists only that process's children. Under
// xargs it takes more arguments from its input (`-v` inverts the match), so it counts as a pattern there.
function namesByPattern({ words, wrappers }) {
  if (words[0] !== "pgrep") return false;
  return !assigned || wrappers.includes("xargs") || !(words.length === 3 && words[1] === "-P" && ownPid(words[2]));
}

// `pkill -P <pid>` (plus a signal) stops this shell's own children: the one pkill that names no pattern.
function onlyOwnChildren(args) {
  let parent = false;
  for (let k = 0; k < args.length; k += 1) {
    if (args[k] === "-P" && ownPid(args[k + 1] ?? "")) {
      parent = true;
      k += 1;
    } else if (args[k] === "-s" || args[k] === "--signal") k += 1;
    else if (!/^-(?:\d+|(?:SIG)?[A-Z]+)$/.test(args[k])) return false;
  }
  return parent;
}

/** Advice, never a deny: the rules a deny would cost too much on (#N closing keywords, rebase, force-push). */
function nudges(command, cwd) {
  const notes = [];
  const commands = readable(command) ?? [];
  // Only a command that writes a PR body or a commit message; a heredoc that merely mentions one writes nothing.
  const writers = commands.filter(({ words: [head, ...args] }) => {
    if (head === "gh") return /^(?:pr|issue)$/.test(ghWords(args)[0] ?? "") && /^(?:create|edit|comment)$/.test(ghWords(args)[1] ?? "");
    return head === "git" && gitWords(args)[0] === "commit";
  });
  if (writers.length) {
    const texts = [command];
    for (const { words } of writers)
      for (let k = 1; k < words.length; k += 1) {
        const flag = words[k].match(/^(--body-file|-F|--file)(?:=(.+))?$/);
        const file = flag && (flag[2] ?? words[k + 1]);
        // STDIN_MESSAGE's pattern, written out: its block stays out of the public export.
        if (!file || /^(?:-|\/dev\/stdin)$/.test(file)) continue;
        try {
          const path = isAbsolute(file) ? file : resolve(cwd ?? process.cwd(), file);
          const stat = statSync(path);
          if (stat.isFile() && stat.size <= BODY_FILE_MAX) texts.push(readFileSync(path, "utf8"));
        } catch {}
      }
    const named = new Set();
    for (const text of texts)
      for (const m of text.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi)) named.add(`#${m[1]}`);
    if (named.size)
      notes.push(
        `Hard lines (nudge): this text names ${[...named].join(", ")} after a closing keyword, and GitHub closes each of them when it merges, PRs included. Keep it only for the issue this PR really closes; otherwise write "PR #N" or "see #N".`,
      );
  }
  for (const { words: [head, ...args] } of commands) {
    if (head !== "git") continue;
    const sub = gitWords(args);
    if (sub[0] === "rebase" && !sub.some((a) => /^--(?:abort|continue|quit|skip)$/.test(a)))
      notes.push(
        "Hard lines (nudge): a PR branch behind its base takes a merge of the base, never a rebase: a rebase rewrites pushed commits, needs a force-push and drops the review threads' anchors.",
      );
    if (sub[0] === "push" && sub.some((a) => /^(?:-f|--force|--force-with-lease(?:=.*)?|--force-if-includes|\+\S+)$/.test(a)))
      notes.push(
        "Hard lines (nudge): a force-push rewrites a pushed branch under its PR and every chat holding it; push new commits instead.",
      );
  }
  return [...new Set(notes)];
}

function log(chat, entry) {
  const dir = join(tmpdir(), "claude-hard-lines");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, `${chat}.log`), `${JSON.stringify(entry)}\n`);
}

advisory(async () => {
  const mode = MODES.has(process.env.RIVET_HARD_LINES) ? process.env.RIVET_HARD_LINES : "shadow";
  if (mode === "off") return;
  const input = await readStdin();
  if (input.tool_name !== "Bash") return;
  const command = String(input.tool_input?.command ?? "");
  if (!command.trim()) return;
  if (command.length > LONG_LINE_CHARS) readStop = WALL_STOP - LONG_READ_MARGIN_MS;
  shellDir = typeof input.cwd === "string" ? input.cwd : null;

  const root = process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? "";
  const chat = CHAT_NAME.test(basename(root)) ? basename(root) : "unknown";
  const hits = breaches(command);
  const reasons = hits.map((h) => `Hard line (${h.rule}): ${h.reason}`);
  const notes = Date.now() > WALL_STOP ? [] : nudges(command, input.cwd);
  if (!hits.length && !notes.length) return;

  if (hits.length) {
    try {
      log(chat, { at: new Date().toISOString(), mode, rules: hits.map((h) => h.rule), command: command.slice(0, 500) });
    } catch {}
  }
  if (mode === "deny" && hits.length) {
    emit({ hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: [...reasons, ...notes].join("\n\n") });
    return;
  }
  const shadow = reasons.map((r) => `${r} (Shadow mode: this call ran. With RIVET_HARD_LINES=deny it would be refused.)`);
  emit({ hookEventName: "PreToolUse", additionalContext: [...shadow, ...notes].join("\n\n") });
});
