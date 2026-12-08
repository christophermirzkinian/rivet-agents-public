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
const ASCII_WORD = /^[A-Za-z0-9_]$/;
// Accents and characters that show nothing go on within a word. An enclosing mark (a keycap) ends one, and so does a
// filler drawn as a blank with width (the Hangul fillers: letters that are also default-ignorable), which reads as a space.
const HIDDEN_OR_MARK = /^[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Mn}\p{Mc}]$/u;
const LETTER = /^\p{L}$/u;
const goesOn = (c: string): boolean => HIDDEN_OR_MARK.test(c) && !LETTER.test(c);
// A variation selector also parts a word: an emoji before it (`ℹ️live`) is not the word's first letter.
const SELECTOR = /^\p{Variation_Selector}$/u;
const LATIN = new Map<string, boolean>();
// A character of a Latin word as a reader sees one: an ASCII word character, a letter or digit that reads as such folded
// with its accents off (`é`, `Ｌ`, `Ⅼ`), or a sign that is one letter (`ⓛ`). A symbol that folds to letters or digits
// (`™`, `¹`, `①`) is no letter of the word: it ends it.
function latin(c: string): boolean {
  if (ASCII_WORD.test(c)) return true;
  let is = LATIN.get(c);
  if (is === undefined) {
    const folded = bare(c);
    is = /^[\p{L}\p{Nd}\p{Nl}]$/u.test(c) ? /^[A-Za-z0-9_]+$/.test(folded) && !HIDDEN_OR_MARK.test(c) : /^\p{So}$/u.test(c) && /^[A-Za-z]$/.test(folded);
    LATIN.set(c, is);
  }
  return is;
}

/** Whether `word`, read with what shows nothing taken out, folded and with its accents off, is a word never read. */
const unsaid = (word: string): boolean => WHOLE_UNSAID.test(bare(word.replace(HIDDEN, "")));

/**
 * `s` with each word the owner never reads replaced by `fill`, a word being a run of Latin characters (`Livé`) read
 * with its hidden characters out, folded and with its accents off. Whole, so "olive" stays, and "alive" split by a soft
 * hyphen is still "alive"; any other letter, a symbol or punctuation ends a word, so `今日はliveで` keeps its kana
 * and `🎉live` its emoji. With `space`, one space after a dropped word goes with it. Every other character stays
 * exactly as written: nothing folded, no hidden character taken out.
 */
export function unsay(s: string, fill = "", { space = false } = {}): string {
  // Plain ASCII: \b reads the same words, and fast.
  if (/^[\t\n\r\x20-\x7e]*$/.test(s)) return s.replace(space ? UNSAID_WORDS_SPACE : UNSAID_WORDS, fill);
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
    while (j < cs.length && (goesOn(cs[j] as string) || latin(cs[j] as string))) j += 1;
    const run = cs.slice(k, j);
    let dropped = unsaid(run.join(""));
    if (dropped) out += fill;
    else {
      // Not the word whole: each part between variation selectors may still be one ("ℹ️live").
      let part = "";
      for (const one of [...run, ""]) {
        if (one && !SELECTOR.test(one)) {
          part += one;
          continue;
        }
        dropped = Boolean(part) && unsaid(part);
        out += (dropped ? fill : part) + one;
        part = "";
      }
      dropped &&= !SELECTOR.test(run[run.length - 1] as string);
    }
    if (dropped && space && cs[j] === " ") j += 1;
    k = j;
  }
  return out;
}
