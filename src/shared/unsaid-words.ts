// The words a row title never shows: "live", which reads as a broadcast. The bridge's row titler
// (bridge/lib/row-titler.mjs `saysUnsaid`) reads a title the same way, so it never sends one the server refuses.

/** Whether a text has a word the owner never reads. Not global, so `test` keeps no state between calls. */
export const UNSAID_WORD = /\blive\b/i;

// Characters that show nothing (zero-width, soft hyphen, joiners, variation selectors): one can split a word the reader
// sees whole.
const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** `s` with its compatibility forms folded and its accents off. */
const bare = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFKC");

/**
 * Every way `s` may read: as written, hidden characters out or as spaces, and each of those folded (`Ｌｉｖｅ`) and
 * with its accents off (`lívé`). The bridge's row titler reads a title the same ways.
 */
export function unsaidReadings(s: string): string[] {
  const out = s.replace(HIDDEN, "");
  const spaced = s.replace(HIDDEN, " ");
  return [...new Set([s, out, spaced, out.normalize("NFKC"), spaced.normalize("NFKC"), bare(out), bare(spaced)])];
}

/** Whether any reading of `s` has a word the owner never reads. */
export const saysUnsaid = (s: string): boolean => unsaidReadings(s).some((reading) => UNSAID_WORD.test(reading));

const UNSAID_WORDS = new RegExp(UNSAID_WORD.source, "gi");
const UNSAID_WORDS_SPACE = new RegExp(`${UNSAID_WORD.source} ?`, "gi");
const WHOLE_UNSAID = new RegExp(`^(?:${UNSAID_WORD.source.replace(/^\\b|\\b$/g, "")})$`, "i");
/** `/^[A-Za-z0-9_]$/.test(c)`, read many times a run, without a regex. */
function asciiWord(c: string): boolean {
  if (c.length !== 1) return false;
  const n = c.charCodeAt(0);
  return (n >= 48 && n <= 57) || (n >= 65 && n <= 90) || (n >= 97 && n <= 122) || n === 95;
}
// Accents, enclosing marks (`l⃝i⃝v⃝e⃝`) and characters that show nothing go on within a word. A filler drawn as a blank
// with width (the Hangul fillers: letters that are also default-ignorable) ends one: it reads as a space.
const HIDDEN_OR_MARK = /^[\p{Cf}\p{Default_Ignorable_Code_Point}\p{M}]$/u;
const LETTER = /^\p{L}$/u;
const goesOn = (c: string): boolean => HIDDEN_OR_MARK.test(c) && !LETTER.test(c);
// What may part a word without being a letter of it: a variation selector after a pictograph (`ℹ️live`), and a mark
// drawn as a sign of its own, an enclosing one with the character it encloses (`1⃣live`, `live1️⃣`, `M⃝live`) or a
// spacing one. After a plain letter or digit a selector shows nothing (`o️live`, `2️live` read whole). A run that is the
// word whole goes first, so letters each in a circle (`l⃝i⃝v⃝e⃝`) still read as one word.
const SELECTOR = /^\p{Variation_Selector}$/u;
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
const SIGN_MARK = /^[\p{Me}\p{Mc}]$/u;
const ENCLOSING = /^\p{Me}$/u;
// The control that draws what follows right to left, letter by letter, so a word written backwards reads forwards
// (`‮evil`): out. Embeddings and isolates keep a Latin word's letters in order, and right-to-left text needs them.
const REORDER = /‮/g;
// A sign drawn as a letter, which a reader may see as a sign of its own beside a word or as one of its letters: a
// modifier or superscript letter (`ᵀᴹ`), a letter-like symbol (`ℹ`) or a circled letter (`Ⓜ`, `ⓛ`).
const SIGN = /^[\p{Lm}\p{So}℀-⅏]$/u;
// The most letters read as one word between signs: more than the longest word never read. Marks and hidden characters
// within it do not count.
const MAX_LETTERS = 12;
// A reading with a word never read somewhere in it, whole or not: a run without one needs no stretch read.
const HAS_UNSAID = new RegExp(UNSAID_WORD.source.replace(/\\b/g, ""), "i");
// Every place a word never read starts, whole or not, overlapping ones too: only there may a stretch be one.
const WORD_STARTS = new RegExp(`(?=${HAS_UNSAID.source})`, "gi");
// Rereads before a run with a word never read in it goes whole: only words nested one in another (`ⓛⓘrefundⓥⓔ`) need more.
const REREADS = 3;
const LATIN = new Map<string, boolean>();
// A character of a Latin word as a reader sees one: an ASCII word character, a letter or digit that reads as such folded
// with its accents off (`é`, `Ｌ`, `Ⅼ`), or a sign that is one letter (`ⓛ`). A symbol that folds to letters or digits
// (`™`, `¹`, `①`) is no letter of the word: it ends it.
function latin(c: string): boolean {
  if (asciiWord(c)) return true;
  let is = LATIN.get(c);
  if (is === undefined) {
    const folded = bare(c);
    is = /^[\p{L}\p{Nd}\p{Nl}]$/u.test(c) ? /^[A-Za-z0-9_]+$/.test(folded) && !HIDDEN_OR_MARK.test(c) : /^\p{So}$/u.test(c) && /^[A-Za-z]$/.test(folded);
    LATIN.set(c, is);
  }
  return is;
}

const FOLDED = new Map<string, string>();
/** A Latin character folded with its accents off, as `unsaid` reads it (`ⓛ` is `l`). */
function folds(c: string): string {
  if (asciiWord(c)) return c;
  let is = FOLDED.get(c);
  if (is === undefined) {
    is = bare(c);
    FOLDED.set(c, is);
  }
  return is;
}

/** Whether `word`, read with what shows nothing taken out, folded and with its accents off, is a word never read. */
const unsaid = (word: string): boolean => WHOLE_UNSAID.test(bare(word.replace(HIDDEN, "")));

/**
 * `part` (Latin characters and what goes on within a word) as `fill` when it is a word never read, any marks before its
 * first letter (a keycap's, after its selector) kept as written; else null.
 */
function dropWord(part: string[], fill: string): string | null {
  let a = 0;
  while (a < part.length && !latin(part[a] as string)) a += 1;
  return a < part.length && unsaid(part.slice(a).join("")) ? part.slice(0, a).join("") + fill : null;
}

/**
 * `s` with each word the owner never reads replaced by `fill`, a word being a run of Latin characters (`Livé`) read
 * with its hidden characters out, folded and with its accents off. Whole, so "olive" stays, and "alive" split by a soft
 * hyphen is still "alive"; any other letter, a symbol or punctuation ends a word, so `今日はliveで` keeps its kana
 * and `🎉live` its emoji. A sign drawn as a letter is read both ways: `ⓛⓘⓥⓔ` goes whole, and `Liveᵀᴹ` loses the
 * word and keeps the sign. With `space`, one space after a dropped word goes with it. A right-to-left override goes
 * (it draws a word written backwards forwards); every other character stays exactly as written: nothing folded, no hidden character taken out. With no
 * `fill`, it reads the result again until nothing more goes, so a word dropped from between two signs leaves no other
 * word standing (`ⓛrefundⓘⓥⓔ`); after a few rereads, a run that still loses a word goes whole.
 */
export function unsay(s: string, fill = "", { space = false } = {}): string {
  // Plain ASCII: \b reads the same words, and fast.
  if (/^[\t\n\r\x20-\x7e]*$/.test(s)) return s.replace(space ? UNSAID_WORDS_SPACE : UNSAID_WORDS, fill);
  const shown = s.replace(REORDER, "");
  let out = unsayOnce(shown, fill, space, false);
  for (let pass = 0, again = fill === "" && out !== shown; again; pass += 1) {
    const next = unsayOnce(out, fill, space, pass === REREADS);
    again = pass < REREADS && next !== out;
    out = next;
  }
  return out;
}

/** Whether a word between signs may start or end at `i` of `run`: at its ends, or beside a sign or what parts a word. */
function edge(run: string[], i: number): boolean {
  const parts = (at: number): boolean => {
    const c = run[at];
    if (c === undefined) return false;
    if (SIGN.test(c) || SIGN_MARK.test(c)) return true;
    if (SELECTOR.test(c)) return PICTOGRAPH.test(run[at - 1] ?? "");
    const next = SELECTOR.test(run[at + 1] ?? "") ? at + 2 : at + 1;
    return ENCLOSING.test(run[next] ?? "");
  };
  return i === 0 || i === run.length || parts(i) || parts(i - 1);
}

function unsayOnce(s: string, fill: string, space: boolean, greedy: boolean): string {
  const cs = Array.from(s);
  let out = "";
  for (let k = 0; k < cs.length; ) {
    const c = cs[k] as string;
    if (!latin(c)) {
      out += c;
      k += 1;
      continue;
    }
    let j = k + 1;
    while (j < cs.length && (latin(cs[j] as string) || goesOn(cs[j] as string))) j += 1;
    const run = cs.slice(k, j);
    const shown = run.join("");
    const whole = HAS_UNSAID.test(bare(shown.replace(HIDDEN, ""))) ? dropWord(run, fill) : null;
    const kept = whole === null ? stretchesOut(run, fill) : whole;
    // On the last read a run that still loses a word goes whole: only words nested one in another get this far.
    const dropped = whole !== null || (greedy && kept !== shown);
    out += greedy && whole === null && kept !== shown ? fill : kept;
    if (dropped && space && cs[j] === " ") j += 1;
    k = j;
  }
  return out;
}

/**
 * `run` with each stretch between signs (`Liveᵀᴹ`, `ℹlive`, `ⓛⓘⓥⓔᵀᴹ`) or beside a keycap (`1️⃣live`, `live1️⃣`) that is
 * a word never read as `fill`, the longest first; what is not dropped stays as written. A stretch reads only its letters
 * (marks and hidden characters come out), so one start is tried for each count of letters before it, and one end for
 * each count of letters in it: a run of marks costs no more than one of letters. Only a start where the letters, each
 * folded, begin a word never read is tried: marks and hidden characters fold to nothing, so a stretch reads as
 * its letters each folded, and the starts of a word are found in one read of the run, not one per start.
 */
function stretchesOut(run: string[], fill: string): string {
  const before = new Int32Array(run.length + 1);
  // The count of letters before each place in the run's letters folded (-1 inside a letter that folds to more than one),
  // and whether a word starts at each count of letters.
  const at: number[] = [];
  let folded = "";
  for (let i = 0; i < run.length; i += 1) {
    const c = run[i] as string;
    let letters = before[i] as number;
    if (latin(c)) {
      const f = folds(c);
      at.push(letters);
      for (let k = 1; k < f.length; k += 1) at.push(-1);
      folded += f;
      letters += 1;
    }
    before[i + 1] = letters;
  }
  const starts = new Uint8Array((before[run.length] as number) + 1);
  let any = false;
  for (const word of folded.matchAll(WORD_STARTS)) {
    const from = at[word.index] as number;
    if (from === -1) continue;
    starts[from] = 1;
    any = true;
  }
  if (!any) return run.join("");
  let out = "";
  let kept = 0;
  let tried = -1;
  for (let p = 0; p < run.length; ) {
    let to = -1;
    let stretch: string | null = null;
    const from = before[p] as number;
    if (starts[from] === 1 && from !== tried && edge(run, p)) {
      tried = from;
      // The first and the last edge for each count of letters, up to the longest a word may be.
      const ends: number[] = [];
      for (let q = p + 1, seen = -1; q <= run.length && (before[q] as number) - from <= MAX_LETTERS; q += 1) {
        if (!edge(run, q)) continue;
        if (before[q] === seen && ends.length > 1 && before[ends.at(-2) as number] === seen) ends.pop();
        ends.push(q);
        seen = before[q] as number;
      }
      for (const end of ends.reverse()) {
        stretch = dropWord(run.slice(p, end), fill);
        if (stretch !== null) {
          to = end;
          break;
        }
      }
    }
    if (stretch === null) {
      p += 1;
      continue;
    }
    out += run.slice(kept, p).join("") + stretch;
    p = kept = to;
  }
  return out + run.slice(kept).join("");
}
