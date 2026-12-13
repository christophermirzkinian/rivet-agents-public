// The words a row title never shows: "live", which reads as a broadcast. The bridge's row titler
// (bridge/lib/row-titler.mjs `saysUnsaid`) reads a title the same way, so it never sends one the server refuses.

/** Whether a text has a word the owner never reads. Not global, so `test` keeps no state between calls. */
export const UNSAID_WORD = /\blive\b/i;

// Characters that show nothing (zero-width, soft hyphen, joiners, variation selectors): one can split a word the reader
// sees whole.
const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** `s` with its compatibility forms folded and its accents off. */
const bare = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFKC");

// Letters a reader takes for Latin ones that no fold turns into them: negative circled and negative squared
// letters, regional indicators, small capitals, letters with a stroke or hook, and the letters of other scripts drawn
// like Latin ones (Cyrillic, Greek, Lisu, Cherokee, Canadian syllabics: the common ones, not Unicode's whole
// confusables list). A hand copy of bridge/lib/lookalikes.mjs (src/shared runs in the web, which cannot import the bridge);
// the two are kept the same by hand. A key is its own NFKD form, so the table read after `bare`
// loses none.
const LIKE: Record<string, string> = {
  a: "ɑⱥαаᴀΑАȺꓮᎪᗩ",
  b: "ƀʙΒВɃꓐᏴᗷ",
  c: "сᴄȼСȻꓚᏟᑕ",
  d: "ԁđɗɖᴅĐƉꓓᎠᗪ",
  e: "еɇᴇҽЕΕɆꓰᎬᕮ",
  f: "ƒꜰꓝᖴ",
  g: "ɡǥɠɢԍǤԌꓖᏀ",
  h: "һħʜНΗĦꓧᎻᕼ",
  i: "іıɨιɩɪІΙƗꓲᎥ",
  j: "јȷɉᴊЈɈꓙᎫᒍ",
  k: "κᴋКΚꓗᏦ",
  l: "łƚɫɬɭʟӏǀŁӀƖꓡᏞᒪ",
  m: "ᴍМΜꓟᎷᗰ",
  n: "ɴƞΝηꓠᑎ",
  o: "оοᴏøОΟØꓳ",
  p: "рρᴘРΡꓑᏢᑭ",
  q: "ԛꞯ",
  r: "ɍʀгɌꓣᎡᖇ",
  s: "ѕꜱʂЅꓢᏚᔕ",
  t: "ŧᴛТΤŦꓔᎢ",
  u: "ʉυμᴜɄꓴᑌ",
  v: "νᴠѵѴꓦᏙᐯʋⱱ",
  w: "ᴡԝѡԜꓪᎳᗯ",
  x: "хχХΧꓫ",
  y: "уʏүɏΥҮɎꓬ",
  z: "ᴢƶΖƵꓜᏃᘔ",
};
// One more script's letters drawn like Latin ones, read the same way.
const MORE: Record<string, string> = {};
/** Each lookalike and the Latin letter it reads as (`🅻` is `l`, `і` is `i`). */
export const LOOKALIKES: Record<string, string> = {};
for (const table of [LIKE, MORE]) for (const [letter, likes] of Object.entries(table)) for (const c of likes) LOOKALIKES[c] = letter;
// The negative circled and negative squared letters and the regional indicators: each a block drawn as A to Z.
for (const first of [0x1f150, 0x1f170, 0x1f1e6]) for (let i = 0; i < 26; i += 1) LOOKALIKES[String.fromCodePoint(first + i)] = String.fromCharCode(97 + i);
// Each key's other case too (`Ƚ` as `ƚ`, `ꮮ` as `Ꮮ`), where it is one letter outside ASCII that no fold changes.
for (const [c, letter] of Object.entries(LOOKALIKES)) {
  for (const o of [c.toLowerCase(), c.toUpperCase()]) {
    if (o !== c && [...o].length === 1 && !/[\x00-\x7f]/.test(o) && o.normalize("NFKD") === o && !(o in LOOKALIKES)) LOOKALIKES[o] = letter;
  }
}
const LOOKALIKE = new RegExp(`[${Object.keys(LOOKALIKES).join("")}]`, "gu");
const HAS_LOOKALIKE = new RegExp(LOOKALIKE.source, "u");
/** `s` with each lookalike as the Latin letter it reads as (`🅻іᴠе` is `live`). */
export const unconfused = (s: string): string => s.replace(LOOKALIKE, (c) => LOOKALIKES[c] ?? c);
/** `s` folded with its accents off and its lookalikes read as letters. */
const unlike = (s: string): string => unconfused(bare(s));

/**
 * Every way `s` may read: as written, hidden characters out or as spaces, and each of those folded (`Ｌｉｖｅ`), with
 * its accents off (`lívé`) and with its lookalikes read as letters (`🅻🅸🆅🅴`, `lіvе`). The bridge's row titler reads
 * a title the same ways.
 */
export function unsaidReadings(s: string): string[] {
  const out = s.replace(HIDDEN, "");
  const spaced = s.replace(HIDDEN, " ");
  return [...new Set([s, out, spaced, out.normalize("NFKC"), spaced.normalize("NFKC"), bare(out), bare(spaced), unlike(out), unlike(spaced)])];
}

/** Whether any reading of `s` has a word the owner never reads. */
export const saysUnsaid = (s: string): boolean => unsaidReadings(s).some((reading) => UNSAID_WORD.test(reading)) || saysBesideLookalike(s);

/**
 * Whether `s`, folded with its lookalikes read as letters, has a word that starts and ends at a word's edge or beside a
 * character its fold changes (a lookalike, an accented letter, `™`), as `bannedWords` reads it: `мlіvе` reads as
 * `mlive`, and the `lіvе` in it is still the word.
 */
function saysBesideLookalike(s: string): boolean {
  let text = "";
  const cut = new Set<number>();
  for (const c of s.replace(HIDDEN, "")) {
    const out = unlike(c).toLowerCase();
    if (out === c.toLowerCase()) text += out;
    else {
      cut.add(text.length);
      text += out;
      cut.add(text.length);
    }
  }
  if (cut.size === 0) return false;
  // A word may start after, or end before, a lookalike or a character that is no word character.
  const after = (i: number): boolean => cut.has(i) || !/\w/.test(text[i - 1] ?? "");
  const before = (i: number): boolean => cut.has(i) || !/\w/.test(text[i] ?? "");
  for (let i = 0; i < text.length; i += 1) {
    if (!after(i)) continue;
    for (let j = i + 1; j <= Math.min(text.length, i + MAX_LETTERS); j += 1) if (before(j) && WHOLE_UNSAID.test(text.slice(i, j))) return true;
  }
  return false;
}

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
// The other bidi controls (the marks, embeddings and isolates) keep each piece's letters in order, but an embedding or
// isolate can swap the pieces inside it, and a space or a right-to-left letter can carry a piece across its edge
// (`ve`, a right-to-left mark, `li`, in a right-to-left isolate, draws a word). A Latin letter outside every embedding
// and isolate is drawn in the order it is read, whatever marks or right-to-left text sit beside it. So when a letter
// that is not right-to-left sits inside one, every bidi control goes; right-to-left text alone in one keeps them all.
const BIDI_CONTROL = /[\u{61c}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;
const OPENS_EMBEDDING = /^[\u{202a}\u{202b}\u{202d}\u{202e}]$/u;
const OPENS_ISOLATE = /^[\u{2066}-\u{2068}]$/u;
const RIGHT_TO_LEFT =
  /^[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}]$/u;
/** `s` with no right-to-left override, and no bidi control at all when a letter that is not right-to-left is in an embedding or isolate. */
function inOrder(s: string): string {
  const t = s.replace(REORDER, "");
  // The open embeddings and isolates (true for an isolate), as the bidi algorithm keeps them: a closing isolate
  // closes the embeddings opened inside it, and a closing embedding never closes an isolate.
  const open: boolean[] = [];
  for (const c of t) {
    if (OPENS_EMBEDDING.test(c)) open.push(false);
    else if (OPENS_ISOLATE.test(c)) open.push(true);
    else if (c === "\u{202c}") {
      if (open.length > 0 && open[open.length - 1] === false) open.pop();
    } else if (c === "\u{2069}") {
      if (open.includes(true)) while (open.pop() === false);
    } else if (open.length > 0 && /^[\p{L}\p{So}]$/u.test(c) && !RIGHT_TO_LEFT.test(c)) return t.replace(BIDI_CONTROL, "");
  }
  return t;
}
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
/**
 * One way `unsay` reads a text: `fold` turns a word into the letters a reader sees, and the two maps keep, per
 * character, whether it is a letter of a Latin word and how it folds.
 */
interface Reader {
  fold: (s: string) => string;
  latin: Map<string, boolean>;
  folded: Map<string, string>;
}
/** Folded with accents off: a lookalike (`і`, `🅻`) is no Latin letter and ends a word, as it did before the table. */
const PLAIN: Reader = { fold: bare, latin: new Map(), folded: new Map() };
/** As PLAIN, and each lookalike is the Latin letter it reads as, so `lіvе` and `🅻🅸🆅🅴` are words. */
const LOOKS: Reader = { fold: unlike, latin: new Map(), folded: new Map() };

// A character of a Latin word as a reader sees one: an ASCII word character, a letter or digit that reads as such folded
// with its accents off (`é`, `Ｌ`, `Ⅼ`), or a sign that is one letter (`ⓛ`). A symbol that folds to letters or digits
// (`™`, `¹`, `①`) is no letter of the word: it ends it.
function latin(c: string, r: Reader): boolean {
  if (asciiWord(c)) return true;
  let is = r.latin.get(c);
  if (is === undefined) {
    const folded = r.fold(c);
    is = /^[\p{L}\p{Nd}\p{Nl}]$/u.test(c) ? /^[A-Za-z0-9_]+$/.test(folded) && !HIDDEN_OR_MARK.test(c) : /^\p{So}$/u.test(c) && /^[A-Za-z]$/.test(folded);
    r.latin.set(c, is);
  }
  return is;
}

/** A Latin character folded with its accents off, as `unsaid` reads it (`ⓛ` is `l`). */
function folds(c: string, r: Reader): string {
  if (asciiWord(c)) return c;
  let is = r.folded.get(c);
  if (is === undefined) {
    is = r.fold(c);
    r.folded.set(c, is);
  }
  return is;
}

/** Whether `word`, read with what shows nothing taken out, folded and with its accents off, is a word never read. */
const unsaid = (word: string, r: Reader): boolean => WHOLE_UNSAID.test(r.fold(word.replace(HIDDEN, "")));

/**
 * `part` (Latin characters and what goes on within a word) as `fill` when it is a word never read, any marks before its
 * first letter (a keycap's, after its selector) kept as written; else null.
 */
function dropWord(part: string[], fill: string, r: Reader): string | null {
  let a = 0;
  while (a < part.length && !latin(part[a] as string, r)) a += 1;
  return a < part.length && unsaid(part.slice(a).join(""), r) ? part.slice(0, a).join("") + fill : null;
}

/**
 * `s` with each word the owner never reads replaced by `fill`, a word being a run of Latin characters (`Livé`) read
 * with its hidden characters out, folded and with its accents off. Whole, so "olive" stays, and "alive" split by a soft
 * hyphen is still "alive"; any other letter, a symbol or punctuation ends a word, so `今日はliveで` keeps its kana
 * and `🎉live` its emoji. A sign drawn as a letter is read both ways: `ⓛⓘⓥⓔ` goes whole, and `Liveᵀᴹ` loses the
 * word and keeps the sign. With `space`, one space after a dropped word goes with it. A right-to-left override goes
 * (it draws a word written backwards forwards), and when a letter that is not right-to-left sits in an embedding or
 * isolate, every other bidi control goes too (they can swap the pieces of a word); every other character stays exactly
 * as written: nothing folded, no other hidden character taken out. With no
 * `fill`, it reads the result again until nothing more goes, so a word dropped from between two signs leaves no other
 * word standing (`ⓛrefundⓘⓥⓔ`); after a few rereads, a run that still loses a word goes whole. The first read takes a
 * lookalike as no letter, so a word beside one (`оlive`) still goes as it did; a second reads each lookalike as the
 * letter it reads as too (`🅻🅸🆅🅴`, `lіvе`, `ʟɪᴠᴇ`, `мlіvе`). With no `fill` the two take turns until neither drops
 * more.
 */
export function unsay(s: string, fill = "", { space = false } = {}): string {
  // Plain ASCII: \b reads the same words, and fast.
  if (/^[\t\n\r\x20-\x7e]*$/.test(s)) return s.replace(space ? UNSAID_WORDS_SPACE : UNSAID_WORDS, fill);
  let out = unsayAs(inOrder(s), fill, space, PLAIN);
  // A word the lookalike read drops can leave one only the first read finds (`оl🅻🅸🆅🅴ive`), so with no `fill` the two
  // take turns until neither drops more. Each turn that goes on drops something, so the text only gets shorter.
  while (HAS_LOOKALIKE.test(bare(out))) {
    const next = unsayAs(out, fill, space, LOOKS);
    if (next === out || fill !== "") return next;
    out = unsayAs(next, fill, space, PLAIN);
  }
  return out;
}

/** `shown` with each word `r` reads as one never read replaced by `fill`, read again with no `fill` (see `unsay`). */
function unsayAs(shown: string, fill: string, space: boolean, r: Reader): string {
  let out = unsayOnce(shown, fill, space, false, r);
  for (let pass = 0, again = fill === "" && out !== shown; again; pass += 1) {
    const next = unsayOnce(out, fill, space, pass === REREADS, r);
    again = pass < REREADS && next !== out;
    out = next;
  }
  return out;
}

/**
 * Whether a word between signs may start or end at `i` of `run`: at its ends, or beside a sign or what parts a word.
 * Read with lookalikes as letters, a lookalike is read both ways too, as `bannedWords` reads it: `мlіvе` loses `lіvе`.
 */
function edge(run: string[], i: number, r: Reader): boolean {
  const parts = (at: number): boolean => {
    const c = run[at];
    if (c === undefined) return false;
    // A lookalike, or a letter that is one with its accents off (`ё`, `ї`), as `saysBesideLookalike` reads them.
    if (SIGN.test(c) || SIGN_MARK.test(c) || (r === LOOKS && unlike(c) !== bare(c))) return true;
    if (SELECTOR.test(c)) return PICTOGRAPH.test(run[at - 1] ?? "");
    const next = SELECTOR.test(run[at + 1] ?? "") ? at + 2 : at + 1;
    return ENCLOSING.test(run[next] ?? "");
  };
  return i === 0 || i === run.length || parts(i) || parts(i - 1);
}

function unsayOnce(s: string, fill: string, space: boolean, greedy: boolean, r: Reader): string {
  const cs = Array.from(s);
  let out = "";
  for (let k = 0; k < cs.length; ) {
    const c = cs[k] as string;
    if (!latin(c, r)) {
      out += c;
      k += 1;
      continue;
    }
    let j = k + 1;
    while (j < cs.length && (latin(cs[j] as string, r) || goesOn(cs[j] as string))) j += 1;
    const run = cs.slice(k, j);
    const shown = run.join("");
    const whole = HAS_UNSAID.test(r.fold(shown.replace(HIDDEN, ""))) ? dropWord(run, fill, r) : null;
    const kept = whole === null ? stretchesOut(run, fill, r) : whole;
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
function stretchesOut(run: string[], fill: string, r: Reader): string {
  const before = new Int32Array(run.length + 1);
  // The count of letters before each place in the run's letters folded (-1 inside a letter that folds to more than one),
  // and whether a word starts at each count of letters.
  const at: number[] = [];
  let folded = "";
  for (let i = 0; i < run.length; i += 1) {
    const c = run[i] as string;
    let letters = before[i] as number;
    if (latin(c, r)) {
      const f = folds(c, r);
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
    if (starts[from] === 1 && from !== tried && edge(run, p, r)) {
      tried = from;
      // The first and the last edge for each count of letters, up to the longest a word may be.
      const ends: number[] = [];
      for (let q = p + 1, seen = -1; q <= run.length && (before[q] as number) - from <= MAX_LETTERS; q += 1) {
        if (!edge(run, q, r)) continue;
        if (before[q] === seen && ends.length > 1 && before[ends.at(-2) as number] === seen) ends.pop();
        ends.push(q);
        seen = before[q] as number;
      }
      for (const end of ends.reverse()) {
        stretch = dropWord(run.slice(p, end), fill, r);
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
