// Letters a reader takes for Latin ones that no Unicode fold (NFKC, NFKD, accents off) turns into them: the
// negative circled and negative squared letters (`🅛`, `🅻`), the regional indicators (`🇱`), small capitals (`ʟɪᴠᴇ`),
// letters with a stroke or hook (`ł`, `đ`, `ɡ`) and the letters of other scripts drawn like Latin ones (`і`, `е`,
// `ν`, `ꓡ`, `Ꮮ`, `ᒪ`). The word checks read a text through this table as well as as written, so a word spelled with them is still the
// word. src/shared/unsaid-words.ts LOOKALIKES is a hand copy for the web, which cannot import the bridge, and the
// shared code the server runs with it; the two are kept the same by hand.

/**
 * Each Latin letter and the letters most often drawn for it: Latin, Cyrillic, Greek, Lisu, Cherokee and Canadian
 * syllabics. Unicode's confusables list is longer: these are the common ones. A key is its own NFKD form, so a fold
 * before the table loses none.
 */
const LIKE = {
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
/** One more script's letters drawn like Latin ones, read the same way. */
/** @type {Record<string, string>} */
const MORE = {};
/** The first letter of each 26-letter block drawn as A to Z: negative circled, negative squared, regional indicators. */
const BLOCKS = [0x1f150, 0x1f170, 0x1f1e6];

/** @type {Record<string, string>} each lookalike and the Latin letter it reads as */
export const LOOKALIKES = {};
for (const table of [LIKE, MORE]) for (const [letter, likes] of Object.entries(table)) for (const c of likes) LOOKALIKES[c] = letter;
for (const first of BLOCKS) for (let i = 0; i < 26; i += 1) LOOKALIKES[String.fromCodePoint(first + i)] = String.fromCharCode(97 + i);
// Each key's other case too (`Ƚ` as `ƚ`, `ꮮ` as `Ꮮ`), where it is one letter outside ASCII that no fold changes.
for (const [c, letter] of Object.entries(LOOKALIKES)) {
  for (const o of [c.toLowerCase(), c.toUpperCase()]) {
    if (o !== c && [...o].length === 1 && !/[\x00-\x7f]/.test(o) && o.normalize("NFKD") === o && !(o in LOOKALIKES)) LOOKALIKES[o] = letter;
  }
}

const LOOKALIKE = new RegExp(`[${Object.keys(LOOKALIKES).join("")}]`, "gu");
/** `s` with each lookalike as the Latin letter it reads as (`🅻іᴠе` is `live`). @param {string} s */
export const unconfused = (s) => s.replace(LOOKALIKE, (c) => LOOKALIKES[c] ?? c);
