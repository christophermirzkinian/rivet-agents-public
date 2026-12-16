import assert from "node:assert/strict";
import { test } from "node:test";
import { redactKeepingLines } from "../lib/redact-cut.mjs";
import { sendRefusal } from "../lib/redact-check.mjs";
import { keepingOwnLinks, ownLinksKeptNow, readingByDefault, redactLine } from "../lib/redact.mjs";
import { GH_TOKEN, HOME, OWN_TOKEN, STRIPE_SECRET, STRIPE_WEBHOOK } from "./redaction-corpus.mjs";

// A link on our own domain is kept whole only where the owner reads it: the board's say and card text, and the CLI check
// that matches it. Every token here is made up at run time.

const RANDOM = ["Zx8Qp2Lm7Rt4", "Vw9Ks3Nb6Hy1", "Jc5Gd0Fa2Xe"].join("");
const PW = ["Sup3r", "S3cretPw"].join("");
/** A host's userinfo mark, written apart so the line reads as no address. */
const AT = "@";
/** A made-up 32-character lower-case hex key, which on its own reads as a word. */
const HEX = ["9f3a7c1e", "5b2d8f40", "6e1c9a7b", "3d5f2e81"].join("");
const ANTHROPIC = ["sk-", "ant-", "api03-Zx9Yw8Vu7Ts6Rq5Po4", "Nm3Lk2Ji1Hg0Fe"].join("");
const JWT = ["ey", "JhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join("");
const AWS = ["AK", "IA", "QWERTYUIOPASDFGH"].join("");

const kept = (line) => keepingOwnLinks(() => redactLine(line, HOME, Infinity));
const logged = (line) => redactLine(line, HOME, Infinity);

/** Lines whose own-domain link the board keeps whole, and a log does not. */
const KEPT = [
  `Onboarding link: https://play.example.com/operator/${OWN_TOKEN}`,
  `(https://play.example.com/operator/${OWN_TOKEN}).`,
  `https://example.com/${OWN_TOKEN}`,
  `https://rivet.example.com/a/${OWN_TOKEN}/b`,
  `play.example.com/operator/${OWN_TOKEN}`,
  `https://play.example.com/operator/${OWN_TOKEN}?lang=en`,
  `[Onboarding](https://play.example.com/operator/${OWN_TOKEN})`,
  `<https://play.example.com/operator/${OWN_TOKEN}>`,
  `"http://play.example.com/operator/${OWN_TOKEN}"`,
  `See [the onboarding link](https://play.example.com/operator/${OWN_TOKEN}) and **HTTPS://play.example.com/operator/${OWN_TOKEN}**`,
  `“https://play.example.com/operator/${OWN_TOKEN}”`,
];

test("the board's reading keeps a link on our own domain whole; a log's still takes its token out", () => {
  for (const line of KEPT) {
    assert.equal(kept(line), line, line);
    assert.ok(!logged(line).includes(OWN_TOKEN), `a log leaked ${line}`);
  }
  assert.equal(ownLinksKeptNow(), false);
});

test("a secret in or beside an own-domain link still goes in the board's reading", () => {
  /** @type {[string, string][]} */
  const cases = [
    [`https://play.example.com/${GH_TOKEN}`, GH_TOKEN],
    [`https://play.example.com/${ANTHROPIC}`, ANTHROPIC],
    [`https://play.example.com/${AWS}`, AWS],
    [`https://play.example.com/${JWT}`, JWT],
    [`https://play.example.com/${STRIPE_SECRET}`, STRIPE_SECRET],
    [`https://play.example.com/${STRIPE_WEBHOOK}`, STRIPE_WEBHOOK],
    // A query is its own run, read as any text is.
    [`https://play.example.com/x?k=${RANDOM}`, RANDOM],
    [`https://play.example.com/x?token=${PW}`, PW],
    // A URL's password, and a value behind a secret's name.
    [`https://admin:${PW}@play.example.com/operator/x`, PW],
    [`token: https://play.example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    // Look-alike hosts are not ours.
    [`https://evilexample.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://play-example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://example.com.evil.io/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://play.example.co/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://example.com${AT}evil.io/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://x//play.example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    // Our link read inside another one opens that one's host: a query, a fragment, a path's `;` or `\`, a quote mark.
    [`https://evil.io/r?u=https://play.example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://evil.io/?example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://evil.io/#example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://evil.io/a;example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://evil.io\\play.example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://evil.io/login?next=example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    // An opening mark inside the other link is still inside it: the board shows one link, on its host.
    [`https://evil.io/r?u=(https://play.example.com/operator/${OWN_TOKEN})`, OWN_TOKEN],
    [`https://evil.io/x*https://play.example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://evil.io/x[a](https://play.example.com/operator/${OWN_TOKEN})`, OWN_TOKEN],
    [`https://evil.io/?{example.com/operator/${OWN_TOKEN}}`, OWN_TOKEN],
    [`https://evil.io/a'example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    [`https://evil.io/a"example.com/operator/${OWN_TOKEN}`, OWN_TOKEN],
    // The board renders no Markdown: a label that holds a link (or a scheme, a path, a bracket) leaves ours inside it.
    [`[https://evil.io/r?u=](https://play.example.com/operator/${OWN_TOKEN})`, OWN_TOKEN],
    [`[evil.io/r?u=](https://play.example.com/operator/${OWN_TOKEN})`, OWN_TOKEN],
    [`[HTTPS:x](https://play.example.com/operator/${OWN_TOKEN})`, OWN_TOKEN],
    [`[a(b](https://play.example.com/operator/${OWN_TOKEN})`, OWN_TOKEN],
    // A key written as a subdomain, in either case, and a path that runs on past an escape.
    [`https://${RANDOM.toLowerCase()}.example.com/`, RANDOM.toLowerCase()],
    [`https://${RANDOM}.example.com/`, RANDOM],
    [`https://${HEX}.example.com/`, HEX],
    [`https://${HEX}-${HEX}.example.com/x`, HEX],
    // A named key glued to a letter or digit, which its own rule reads only standing alone.
    [`https://play.example.com/operator/${AWS}v2`, AWS],
    [`https://play.example.com/operator/x${GH_TOKEN}`, GH_TOKEN],
    [`https://play.example.com/operator/${OWN_TOKEN}%41x`, OWN_TOKEN],
    [`https://play.example.com/operator/${OWN_TOKEN}~x`, OWN_TOKEN],
  ];
  for (const [line, secret] of cases) {
    assert.ok(!kept(line).includes(secret), `the board kept ${line}: ${kept(line)}`);
    assert.ok(!logged(line).includes(secret), `a log kept ${line}`);
  }
});

test("say's check matches the board: an own-domain link is neither refused nor noted, other tokens still are", () => {
  const text = `Forward this to the operator: https://play.example.com/operator/${OWN_TOKEN}`;
  assert.deepEqual(sendRefusal([["--text", text]], HOME, { keepOwnLinks: true }), { refusal: null, notes: [] });
  // Without the option (an email reader's card check) it is noted as before.
  assert.equal(sendRefusal([["--text", text]], HOME).notes.length, 1);
  const leaky = sendRefusal([["--text", `${text} and ${GH_TOKEN}`]], HOME, { keepOwnLinks: true });
  assert.match(leaky.refusal ?? "", /line 1 \(github token\)/);
  assert.equal(sendRefusal([["--text", `https://play.example.com/x/${RANDOM}?k=${RANDOM}`]], HOME, { keepOwnLinks: true }).notes.length, 1);
  assert.equal(ownLinksKeptNow(), false);
});

test("redactKeepingLines keeps own links only when asked, and the flag never outlives its read", () => {
  const text = `line one\nhttps://play.example.com/operator/${OWN_TOKEN}`;
  assert.equal(redactKeepingLines(text, { keepOwnLinks: true }), text);
  assert.ok(!redactKeepingLines(text).includes(OWN_TOKEN));
  assert.throws(() => keepingOwnLinks(() => { throw new Error("boom"); }), /boom/);
  assert.equal(ownLinksKeptNow(), false);
  assert.throws(() => keepingOwnLinks(async () => 1), /synchronously/);
  assert.equal(ownLinksKeptNow(), false);
  // Nested reads keep the outer reading's flag.
  keepingOwnLinks(() => {
    keepingOwnLinks(() => 0);
    assert.equal(ownLinksKeptNow(), true);
    // A read by default inside the board's reading cuts the link, then gives the flag back.
    assert.ok(!readingByDefault(() => redactLine(`https://play.example.com/operator/${OWN_TOKEN}`, HOME, Infinity)).includes(OWN_TOKEN));
    assert.equal(ownLinksKeptNow(), true);
  });
  assert.equal(ownLinksKeptNow(), false);
  assert.throws(() => readingByDefault(async () => 1), /synchronously/);
});

test("the start check reads each `[` one way, so a run of brackets cannot stall the board's reading", () => {
  for (const before of [" " + "[[](".repeat(74) + "!", " " + "[".repeat(290), " " + "[(".repeat(140) + "!"]) {
    const started = performance.now();
    kept(`${before}${"a".repeat(24)}`);
    assert.ok(performance.now() - started < 200, `${before.length} characters before a run took ${performance.now() - started} ms`);
  }
});
