import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { PushSender } from "../src/server/push.js";
import { BOARD_MEDIA, keepingOwnLinks, redactBody, redactId, redactText, redactUrl, replyForOthers, SAY_MEDIA, withoutOwnLinks } from "../src/server/redact.js";
import type { PushSubscriptionRow } from "../src/server/store.js";
import { bearer, BOARD_TOKEN, browser, EXAMPLE_BOARD, putBoard, startServer, type TestServer } from "./helpers.js";
import { BRIDGE_TOKEN, revOf } from "./helpers.js";

// Made-up secret shapes only, built at run time so no token shape sits in the source.
const GH = "gh" + "p_" + "Zq9".repeat(12);
const PASSWORD = "qzvtkfakepass";
const FAKES = [GH, PASSWORD];
const leaked = (text: string) => FAKES.filter((fake) => text.includes(fake));

describe("redactText", () => {
  it("keeps text the redactor finds nothing in as written, indents and tabs included", () => {
    for (const text of ["- a\n  - nested\n\tcode", "Merged #712 → deployed ✅ https://github.com/x/y/pull/712", "2026-10-28T01:02:03.000Z", "pr2022-checkout", "line one  \r\nline two"])
      expect(redactText(text)).toBe(text);
  });

  it("keeps a public post's link whole and still redacts a secret in its query, path or user", () => {
    const links = [
      "https://youtube.com/shorts/qT7vLm2pR9x",
      "https://youtube.com/shorts/-kB3nD4wF5g",
      "https://youtube.com/shorts/Xz8Wv6Ut4Sr",
      "https://www.youtube.com/watch?v=qT7vLm2pR9x",
      "https://youtu.be/Xz8Wv6Ut4Sr",
      "https://www.youtube.com/@exampleapp/shorts",
      "https://www.instagram.com/exampleapp/reel/Cx2mNp8Qr--/",
      "https://www.instagram.com/reel/Cx2mNp8Qr--/",
      "https://www.instagram.com/p/Cx2mNp8Qr--/",
      "https://www.reddit.com/r/IndieDev/comments/1qwert7/",
      "https://www.reddit.com/r/IndieDev/comments/1qwert7/a_physics_puzzle_app/",
      "https://www.reddit.com/r/IndieDev/s/AbCdEf1234",
      "https://www.tiktok.com/@exampleapp/video/7312345678901234567",
      "https://vm.tiktok.com/ZMkpwRxyz/",
      "https://apps.apple.com/au/app/example-app/id6478123456",
      "https://play.google.com/store/apps/details?id=dev.example.app",
    ];
    // As the monitor's reply carried them: one to a line, after a word, and at a sentence's end.
    const reply = `Here are the posts:\n${links.map((link) => `- ${link}`).join("\n")}\nWatch https://youtu.be/Xz8Wv6Ut4Sr.`;
    expect(redactText(reply)).toBe(reply);
    for (const link of links) expect(redactUrl(link)).toBe(link);
    const query = `Zx8Qp2Lm7Rt4${"Vw9Ks3Nb"}`;
    for (const text of [
      `https://youtu.be/Xz8Wv6Ut4Sr?si=${query}`,
      `https://youtube.com/shorts/qT7vLm2pR9x?token=${PASSWORD}`,
      `https://www.instagram.com/reel/Cx2mNp8Qr--/?igsh=${query}`,
      `https://youtube.com/shorts/qT7vLm2pR9x/${GH}`,
      `https://youtube.com/shorts/${GH}`,
      `https://www.instagram.com/${GH}/reel/Cx2mNp8Qr--/`,
      `https://www.instagram.com/${query}/reel/Cx2mNp8Qr--/`,
      `https://www.reddit.com/r/${query}/s/AbCdEf1234`,
      `https://bob:${PASSWORD}@youtube.com/shorts/qT7vLm2pR9x`,
    ]) {
      expect(leaked(redactText(text))).toEqual([]);
      expect(redactText(text)).not.toContain(query);
    }
    // A value under a secret's name goes, link-shaped or not.
    expect(redactText("password: https://youtu.be/Xz8Wv6Ut4Sr")).not.toContain("Xz8Wv6Ut4Sr");
  });

  it("redacts a token or a password, never longer than it was", () => {
    for (const text of [`gh api -H 'Authorization: Bearer ${GH}' /user failed`, `- step\n  DB password: ${PASSWORD}\n- next`, `token ${GH}`]) {
      const out = redactText(text);
      expect(leaked(out)).toEqual([]);
      expect(out.length).toBeLessThanOrEqual(text.length);
      expect(redactText(out)).toBe(out);
    }
  });

  it("never keeps text an escape sequence or a control character hides a secret in", () => {
    for (const text of [`ok\u001b]0;${GH}\u0007`, `\u001b]0;password: ${PASSWORD}\u0007Ready`, `a\u0000${GH}`]) expect(leaked(redactText(text))).toEqual([]);
  });

  it("redacts a string under a key that names a secret, and not one under author or auth-like words", () => {
    expect(redactBody({ extra: { password: PASSWORD, apiKey: "qzvtkfake", db_token: "qzvtkfake", PGPASSWORD: PASSWORD, credentials: { primary: PASSWORD }, author: "Rivet", authored: "today" } })).toEqual({
      extra: { password: "[redacted]", apiKey: "[redacted]", db_token: "[redacted]", PGPASSWORD: "[redacted]", credentials: "[redacted]", author: "Rivet", authored: "today" },
    });
  });

  it("keeps a tool call's or client's opaque id and refuses one shaped as a credential", () => {
    const toolId = `toolu_01${"Qx9".repeat(7)}`;
    expect(redactBody({ id: toolId, clientId: toolId })).toEqual({ id: toolId, clientId: toolId });
    expect(redactId(GH)).not.toBe(GH);
    expect(leaked(redactId(`x_${GH}`))).toEqual([]);
    expect(leaked(redactBody({ id: `x ${GH}` }).id)).toEqual([]);
    const aws = `X_AKIA${"ABCDEFGHIJKLMNOP"}`;
    const sk = `xsk-${"qz9v".repeat(4)}`;
    expect(redactId(aws)).toBe("[redacted]");
    expect(redactId(`x-${sk.slice(1)}`)).toBe("[redacted]");
    expect(redactId(sk)).toBe(sk);
    const task = `task-${["0a1b2c3d", "0a1b", "4a1b", "8a1b", "0a1b2c3d4e5f"].join("-")}`;
    expect(redactId(task)).toBe(task);
    const hashed = `card.${"0123456789abcdef".repeat(2)}`;
    expect(redactId(hashed)).toBe(hashed);
  });

  it("redacts a secret-named object whole, the names of its entries included", () => {
    expect(redactBody({ extra: { tokens: { [PASSWORD]: "read" }, secrets: {} } })).toEqual({ extra: { tokens: "[redacted]", secrets: {} } });
  });

  it("drops an entry whose key holds a secret and keeps everything else", () => {
    expect(redactBody({ title: `see ${GH}`, n: 3, ok: true, none: null, list: ["fine", `password: ${PASSWORD}`], [GH]: "x" })).toEqual({
      title: expect.not.stringContaining(GH),
      n: 3,
      ok: true,
      none: null,
      list: ["fine", expect.not.stringContaining(PASSWORD)],
    });
  });
});

describe("redactUrl", () => {
  it("keeps a shared file's id in a link's path and drops a secret in its query or user", () => {
    const shared = "https://files.example.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/view";
    expect(redactUrl(shared)).toBe(shared);
    expect(redactUrl(`https://h.example/p?access_token=${GH}#x`)).toBe("https://h.example/p");
    expect(redactUrl(`https://bot:${PASSWORD}@h.example/p?page=2`)).toBe("https://h.example/p?page=2");
    expect(leaked(redactUrl(`not a url ${GH}`))).toEqual([]);
    expect(leaked(redactUrl(`https://h.example/${GH}/x`))).toEqual([]);
    expect(leaked(redactUrl(`https://h.example/%67hp_${"Zq9".repeat(12)}`))).toEqual([]);
    expect(redactUrl(`https://h.example/?%70assword=${PASSWORD}`)).toBe("https://h.example/");
    expect(leaked(redactUrl(`https://h.example/password=${PASSWORD}`))).toEqual([]);
    expect(leaked(redactUrl(`https://h.example/%E2%84%A2/${GH}`))).toEqual([]);
    expect(leaked(redactUrl(`https://${GH}.example/p`))).toEqual([]);
    const google = `AIza${"Zq9".repeat(10)}`;
    expect(redactUrl(`https://${google}.example/p`)).toBe("[redacted]");
    expect(redactUrl(`https://bot@${google}.example:8443/p`)).toBe("[redacted]");
    expect(redactUrl(` https://${google}.example/p`)).toBe("[redacted]");
    expect(redactUrl(`https://AI\tza${"Zq9".repeat(10)}.example/p`)).toBe("[redacted]");
    expect(leaked(redactUrl(`https://h.example/X_AKIA${"ABCDEFGHIJKLMNOP"}`))).toEqual([]);
    expect(redactUrl(`https://h.example/X_AKIA${"ABCDEFGHIJKLMNOP"}`)).not.toContain("AKIA");
    const longPart = `${"G".repeat(93)}_sk-${"Q".repeat(32)}`;
    expect(redactUrl(`https://h.example/${longPart}`)).toBe("https://h.example/");
    expect(redactId(longPart)).toBe("[redacted]");
    const started = performance.now();
    expect(redactId(`${"_eyJ".repeat(50000)}.AAAAAA`)).toBe("[redacted]");
    expect(redactUrl(`https://h.example/${"_eyJ".repeat(50000)}.AAAAAA`)).toBe("https://h.example/");
    expect(performance.now() - started).toBeLessThan(500);
    expect(redactId("a".repeat(257))).toBe("[redacted]");
    expect(redactUrl(`https://eyJ${"A".repeat(6)}.${"B".repeat(6)}.${"C".repeat(6)}.example/p`)).toBe("[redacted]");
    const digestFile = `https://h.example/${"0123456789abcdef".repeat(2)}.pdf`;
    expect(redactUrl(digestFile)).toBe(digestFile);
    expect(redactUrl("https://user:pw@Example.COM:8080/a")).toBe("https://example.com:8080/a");
    expect(redactUrl(`https://h.example/?a=1&password=${PASSWORD}`)).toBe("https://h.example/");
    expect(redactUrl("https://github.com/example-org/example-repo/pull/12?tab=files#diff")).toBe("https://github.com/example-org/example-repo/pull/12?tab=files#diff");
  });

  it("keeps a media digest where a file is named by one, and nowhere else", () => {
    const sha = "0123456789abcdef".repeat(4);
    const card = { media: { stills: [{ sha256: sha }] }, links: [{ url: "https://claude.ai/artifact/3A1f6kW19m6k6umKNLN" }] };
    expect(redactBody({ needs: [card] }, BOARD_MEDIA)).toEqual({ needs: [card] });
    expect(redactBody({ images: [sha], video: sha }, SAY_MEDIA)).toEqual({ images: [sha], video: sha });
    expect(redactBody({ text: sha }).text).not.toBe(sha);
    // Only where the route checks a media file is named: not under a board's unknown field, nor a say's nested one.
    for (const [body, media] of [[{ images: [sha], video: sha, extra: { media: { sha256: sha } } }, BOARD_MEDIA], [{ extra: { video: sha } }, SAY_MEDIA]] as const)
      expect(JSON.stringify(redactBody(body, media))).not.toContain(sha);
  });
});

class FakeSender implements PushSender {
  readonly payloads: string[] = [];
  async send(_target: PushSubscriptionRow, payload: string): Promise<number> {
    this.payloads.push(payload);
    return 201;
  }
}

describe("what the board token writes is stored and pushed redacted", () => {
  let server: TestServer;
  let sender: FakeSender;
  let cookie: string;

  beforeEach(async () => {
    sender = new FakeSender();
    server = await startServer({ RIVET_VAPID_PUBLIC_KEY: "BPublicKeyForTests", RIVET_VAPID_PRIVATE_KEY: "private-key-for-tests", RIVET_VAPID_SUBJECT: "mailto:ops@example.com" }, { pushSender: sender });
    cookie = server.cookie();
    await fetch(`${server.base}/api/push/subscribe`, {
      method: "POST",
      headers: browser(cookie),
      body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/device-1", keys: { p256dh: "BKey1", auth: "auth1" } }),
    });
  });

  afterEach(async () => {
    await server.close();
  });

  const post = (path: string, body: unknown) => fetch(`${server.base}${path}`, { method: "POST", headers: bearer(BOARD_TOKEN), body: JSON.stringify(body) });

  /** Every byte of the server's data folder (the SQLite file and its log), read as text. */
  const stored = () =>
    readdirSync(server.dataDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1"))
      .join("\n");

  it("redacts card, say and comment text before it is stored, shown or pushed", async () => {
    const card = { id: "leaky-card", kind: "decision", title: `deploy failed: token ${GH}`, ask: `Ran:\n  gh api -H 'Authorization: Bearer ${GH}'\nDB password: ${PASSWORD}`, options: [{ label: "Ship it" }] };
    const update = { id: "leaky-update", kind: "update", title: "Merged", tag: "Merged", ask: `password: ${PASSWORD}` };
    expect((await putBoard(server.base, { ...EXAMPLE_BOARD, needs: [...EXAMPLE_BOARD.needs, card, update] })).status).toBe(200);
    // Comments go under an update card stored before the server took new ones as Got it cards (2026-11-01).
    const before = server.app.store.getBoard()!;
    expect(server.app.store.putBoard({ ...before.board, needs: [...before.board.needs, { id: "old-update", kind: "update", title: "Merged", thread: "main" }] }, before.version)).toBeTruthy();
    expect((await fetch(`${server.base}/api/board/needs/leaky-item`, { method: "PUT", headers: bearer(BOARD_TOKEN), body: JSON.stringify({ kind: "decision", title: `item ${GH}`, ask: "Keep it?" }) })).status).toBe(200);
    expect((await post("/api/bridge/say", { text: `the deploy said: password: ${PASSWORD}` })).status).toBe(201);
    expect((await post("/api/board/needs/old-update/comments", { text: `the key was ${GH}` })).status).toBe(201);

    const board = await (await fetch(`${server.base}/api/board`, { headers: { cookie } })).text();
    expect(board).toContain("leaky-card");
    expect(board).toContain("Watch the video and approve or send changes.");
    // A say replying to nothing is a Got it card.
    expect(board).toContain("the deploy said");
    for (const text of [board, ...sender.payloads, stored()]) expect(leaked(text)).toEqual([]);
    expect(sender.payloads.length).toBeGreaterThan(0);
  });

  it("redacts the ask text an agent writes", async () => {
    expect((await post("/api/asks", { id: "a-1", words: "Cache keys: never forgotten", stage: "needs-you", note: `tried ${GH}` })).status).toBe(201);
    expect(leaked(stored())).toEqual([]);
  });

  it("refuses a card whose options redaction would make read the same", async () => {
    const card = { id: "session-policy", kind: "decision", title: "Choose session expiry", ask: "How long should a sign-in last?", options: [{ label: "Session: expire after one hour" }, { label: "Session: expire after six hours" }] };
    const response = await putBoard(server.base, { ...EXAMPLE_BOARD, needs: [...EXAMPLE_BOARD.needs, card] });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("two options read the same");
  });

  it("refuses a secret in an id-like field instead of storing it", async () => {
    expect((await post("/api/bridge/say", { text: "hi", replyTo: GH })).status).toBe(400);
    expect(leaked(stored())).toEqual([]);
  });

  it("keeps a link on our own domain whole in a say the owner reads, and still takes a token out beside it", async () => {
    // A made-up access token, as an operator's onboarding link carries one.
    const token = ["Qk7Zr2Wp9Lx4", "Vn8Tb3Hs6Jm1", "Fd5Gc0Ya_Ke-", "Ru2Xo7N"].join("");
    const link = `https://play.example.com/operator/${token}`;
    const said = await post("/api/bridge/say", { text: `Forward to the operator: ${link} (old key ${GH})` });
    expect(said.status).toBe(201);
    const board = await (await fetch(`${server.base}/api/board`, { headers: { cookie } })).text();
    expect(board).toContain(link);
    expect(leaked(board)).toEqual([]);
    // A later board write reads the stored say again and keeps the link.
    const now = server.app.store.getBoard()!;
    expect((await putBoard(server.base, { ...now.board, needs: now.board.needs })).status).toBe(200);
    expect(await (await fetch(`${server.base}/api/board`, { headers: { cookie } })).text()).toContain(link);
    expect(leaked(stored())).toEqual([]);
    // Every other reader keeps taking it out: the memo of the board's reading answers for none of them.
    expect(redactText(link)).not.toContain(token);
    expect(redactText(link, { keepOwnLinks: true })).toBe(link);
    expect(redactText(link)).not.toContain(token);
    expect(redactBody({ text: link }, BOARD_MEDIA).text).not.toContain(token);
    // The titlers' models read the board's words too, and get them by default: a say that opens a thread, and a
    // row's words queued for a short title.
    expect((await post("/api/bridge/say", { text: `Onboarding: ${link}`, new: true })).status).toBe(201);
    const db = new DatabaseSync(join(server.dataDir, "rivet.sqlite"));
    db.prepare("INSERT INTO short_titles (hash, text, queued_at) VALUES (?, ?, ?)").run("f".repeat(64), `Onboarding: ${link}`, new Date().toISOString());
    db.close();
    // The owner's line too: an answer copies the card's title, own link and all, into a line of his.
    const owner = await fetch(`${server.base}/api/chat`, { method: "POST", headers: browser(cookie), body: JSON.stringify({ clientId: "c-own-link", text: `Approved: ${link}` }) });
    expect(owner.status).toBe(202);
    for (const path of ["/api/bridge/threads/untitled", "/api/bridge/short-titles"]) {
      const sent = await (await fetch(`${server.base}${path}`, { headers: bearer(BRIDGE_TOKEN) })).text();
      expect(sent).toContain("Onboarding: https:[redacted]");
      expect(sent).not.toContain(token);
    }
    // What leaves the board for the bridge (a reply's snapshot) loses the token, a link button's address too, and nothing
    // else; read the default way whatever scope it runs in.
    const reply = { id: "r-1", itemTitle: `Onboard ${link}`, item: { title: `Onboard ${link}`, headSha: "a".repeat(40), links: [{ label: "Open", url: link }] }, choice: "Yes" };
    expect(JSON.stringify(withoutOwnLinks(reply))).not.toContain(token);
    expect(JSON.stringify(keepingOwnLinks(() => withoutOwnLinks(reply)))).not.toContain(token);
    expect(withoutOwnLinks(reply)).toMatchObject({ id: "r-1", item: { headSha: "a".repeat(40), links: [{ label: "Open" }] }, choice: "Yes" });
    expect(withoutOwnLinks(reply).itemTitle).toMatch(/^Onboard https:\[redacted/);
    expect(withoutOwnLinks({ url: "https://github.com/rivet/x/pull/12" })).toEqual({ url: "https://github.com/rivet/x/pull/12" });
    const nestedButton = `https://evil.example/r?https://play.example.com/operator/${token}`;
    expect(keepingOwnLinks(() => withoutOwnLinks({ url: nestedButton }))).toEqual({ url: "https://evil.example/r" });
    // Our host written another way still opens our page, so its token goes too.
    for (const written of ["play.example.com/operator/\n", "play.example%2ecom/operator/", `play.example${String.fromCodePoint(0x3002)}com/operator/`, "play.example.com/operator/\t", "play.example.com./operator/\n", `${"play.example.com".toUpperCase()}:443/operator/%0A`]) {
      expect(JSON.stringify(withoutOwnLinks({ links: [{ label: "Open", url: `https://${written}${token}` }] }))).not.toContain(token.slice(0, 12));
    }
    // A token written in escapes, wholly, in part, twice over or split by an escaped space, reads as one word.
    const escaped = (text: string, every: number) => Array.from(text, (char, at) => (at % every === 0 ? `%${char.charCodeAt(0).toString(16).padStart(2, "0")}` : char)).join("");
    for (const path of [escaped(token, 1), escaped(token, 10), escaped(token, 1).replaceAll("%", "%25"), `${token.slice(0, 20)}%20${token.slice(20)}`]) {
      const out = JSON.stringify(withoutOwnLinks({ url: `https://play.example.com/operator/${path}` }));
      expect(out).not.toContain(path.slice(0, 12));
      expect(decodeURIComponent(decodeURIComponent(out)).replaceAll(" ", "")).not.toContain(token.slice(0, 12));
    }
    expect(withoutOwnLinks({ url: "https://play.example.com/banner" })).toEqual({ url: "https://play.example.com/banner" });
    expect(withoutOwnLinks({ url: "https://play.example.com/r/racing?tab=1#top" })).toEqual({ url: "https://play.example.com/r/racing?tab=1#top" });
    // Only plain short words stay: a malformed escape, invisible letters or a token in the query or fragment go too.
    const filler = "%E3%85%A4";
    for (const tail of [`${escaped(token, 1).replaceAll("%", "%25")}%25`, `${filler}${token.slice(0, 15)}${filler}${token.slice(15, 30)}${filler}${token.slice(30)}`, `x?k=${token}`, `x#${token}`]) {
      const out = withoutOwnLinks({ url: `https://play.example.com/operator/${tail}` }).url;
      expect(out).toMatch(/^https:\/\/play\.example\.com\/(operator\/.*\[redacted\])?/);
      expect(decodeURIComponent(out.replaceAll("%25", "%"))).not.toContain(token.slice(0, 10));
    }
    // The owner's own words in an answer go as he typed them; only what it copied from the card loses the link.
    const answer = replyForOthers({ ...reply, text: `send it on: ${link}` });
    expect(answer.text).toBe(`send it on: ${link}`);
    expect(answer.itemTitle).not.toContain(token);
  });

  it("serves an answer to the board token as the bridge's reply event carries it, and whole to the owner", async () => {
    const token = ["Wm4Qz8Rk1Tn6", "Yb3Lp7Xc2Vf9", "Hd0Js5Ga_Ne-", "Ku6Po1M"].join("");
    const link = `https://play.example.com/operator/${token}`;
    const card = { id: "onboard-op", kind: "approval", title: `Onboard ${link}`, ask: "Send the operator this link?" };
    expect((await putBoard(server.base, { ...EXAMPLE_BOARD, needs: [...EXAMPLE_BOARD.needs, card] })).status).toBe(200);
    const made = await fetch(`${server.base}/api/replies`, {
      method: "POST",
      headers: browser(cookie),
      body: JSON.stringify({ clientId: "client-own-link", itemId: "onboard-op", rev: await revOf(server.base, cookie, "onboard-op"), decision: "approve", text: `done, ${link}` }),
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const { id } = (await made.json()) as { id: string };
    const asRivet = (await (await fetch(`${server.base}/api/replies/${id}`, { headers: bearer(BOARD_TOKEN) })).json()) as { itemTitle: string; text: string };
    expect(asRivet.itemTitle).not.toContain(token);
    expect(asRivet.text).toBe(`done, ${link}`);
    const listed = await (await fetch(`${server.base}/api/replies?limit=10`, { headers: bearer(BOARD_TOKEN) })).text();
    expect(listed.split(token).length - 1).toBe(1);
    const handled = (await (await fetch(`${server.base}/api/replies/${id}/handled`, { method: "POST", headers: bearer(BOARD_TOKEN) })).json()) as { itemTitle: string };
    expect(handled.itemTitle).toBe(asRivet.itemTitle);
    const asOwner = (await (await fetch(`${server.base}/api/replies/${id}`, { headers: { cookie } })).json()) as { itemTitle: string };
    expect(asOwner.itemTitle).toBe(`Onboard ${link}`);
  });

  it("cuts an own link read out of another link's query, and cuts long runs in linear time", () => {
    const token = ["Pz3Kq8Wn1Xr6", "Tc9Lm4Vb7Hd2", "Gs5Fj0Ya_Qe-", "Nu8Ro3B"].join("");
    const nested = `https://evil.example/r?https://play.example.com/operator/${token}`;
    expect(keepingOwnLinks(() => redactUrl(nested))).toBe("https://evil.example/r");
    const own = `https://play.example.com/operator/${token}`;
    expect(keepingOwnLinks(() => redactText(`Open ${own}`))).toBe(`Open ${own}`);
    const blob = "x".repeat(20000);
    const started = performance.now();
    expect(withoutOwnLinks(blob)).toBe(blob);
    expect(withoutOwnLinks(`${blob} ${own}`)).not.toContain(token);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
