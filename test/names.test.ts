import { afterEach, describe, expect, it } from "vitest";

import { APP_NAME, chatName, checkedAgentName, checkedAppName, RIVET_NAME, hisCutWords, hisOwnWords, hisWords, nameHostedAgent, rivetWords, STORED_NAME, UNNAMED_AGENT } from "../src/shared/names.js";

describe("chatName", () => {
  it("reads the monitor's chat as Rivet and a chat named for the old name with rivet", () => {
    expect(chatName("rivet")).toBe("Rivet");
    expect(chatName("rivet-coming")).toBe("rivet-coming");
    expect(chatName("ops-rivet-v2")).toBe("ops-rivet-v2");
    expect(chatName("rivetian")).toBe("rivetian");
  });

  it("puts a hosted agent's name in as it is spelt, never as a replacement pattern", () => {
    nameHostedAgent("A$&b$'");
    expect(chatName("rivet-coming")).toBe("a$&b$'-coming");
    nameHostedAgent(null);
    expect(chatName("rivet-coming")).toBe("rivet-coming");
  });
});

describe("rivetWords", () => {
  afterEach(() => nameHostedAgent(null));

  it("renames the old name in any case and never renames a name with the old name in it again", () => {
    nameHostedAgent("Rivet Jr");
    expect(rivetWords("RIVET is restarting")).toBe("RIVET JR is restarting");
    expect(rivetWords("Rivet is on it")).toBe("Rivet Jr is on it");
    expect(rivetWords("Rivet Jr and RIVET JR are on it")).toBe("Rivet Jr and RIVET JR are on it");
    nameHostedAgent("Rivetta");
    expect(rivetWords("Rivet and Rivetta")).toBe("Rivetta and Rivetta");
  });

  it("is done in one pass: a second changes nothing", () => {
    const texts = ["Rivet is on it", "RIVET is restarting", "Rivet Jr said Rivet's line", "RIVET and RIVET JR", "éRivet and Rivet", `${APP_NAME} · Rivet`];
    for (const name of [null, "Rivet Jr", "Rivetta", "Big Rivet", "Ha", "RIVET-bot", "Pip"]) {
      nameHostedAgent(name, name ? "Acme Agents" : null);
      for (const text of texts) expect(rivetWords(rivetWords(text)), `${name}: ${text}`).toBe(rivetWords(text));
    }
  });

  it("refuses an app name with the build's app name, its stored name or the old name in it", () => {
    for (const app of [`${APP_NAME} Cloud`, `${STORED_NAME} Cloud`, "Rivet Cloud", "rivet agents cloud", "RIVET", APP_NAME]) expect(checkedAppName(app), app).toBeNull();
    expect(checkedAppName(" Acme Cloud ")).toBe("Acme Cloud");
  });

  it("refuses an agent name with the build's app name, its stored name or the old name in it as a word, in any case", () => {
    for (const name of ["Rivet and Bolt", "rivet and bolt", "Acme Rivet", "Pip RIVET", "rivet jr", "Rivet", `${APP_NAME} Pip`, "Rivet-Bolt"]) expect(checkedAgentName(name), name).toBeNull();
    for (const name of ["Pip", "Rivetta", "Rivetyun", "Bolt"]) expect(checkedAgentName(name), name).toBe(name);
  });

  it("settles in one pass for an agent and an app as the server and the app take them, the unnamed agent for a refused name", () => {
    const pairs = [["Rivet and Bolt", "Bolt"], ["Acme Rivet", "Acme"], ["Rivetbolt", "bolt"], ["Rivetbolt", "BOLT"], ["Pip", "Pip Cloud"], ["Bolt Pip", "Bolt"], ["Rivetta", "etta"], ["Rivetyun", "yun"], ["Pip", "Acme Agents"], ["Agent", "Agents"]];
    const texts = ["Rivet and Bolt", "Acme Rivet", "Rivetbolt", `${APP_NAME} · Rivet is on it`, "RIVET and RIVET", `Updates from ${STORED_NAME}`, "Bolt Pip and Rivet", "Rivetyun"];
    for (const [raw, rawApp] of pairs) {
      nameHostedAgent(checkedAgentName(raw) ?? UNNAMED_AGENT, checkedAppName(rawApp));
      for (const text of texts) {
        const once = rivetWords(text);
        expect(rivetWords(once), `${raw} ${rawApp}: ${text}`).toBe(once);
      }
    }
    nameHostedAgent(checkedAgentName("Rivet and Bolt") ?? UNNAMED_AGENT, checkedAppName("Bolt"));
    expect(RIVET_NAME).toBe(UNNAMED_AGENT);
    expect(rivetWords("Rivet and Bolt")).toBe("Agent and Bolt");
  });

  it("keeps an accepted app name and the words it wrote the same on a second and a third pass", () => {
    const texts = [`${APP_NAME} · Rivet`, `${STORED_NAME} is on it`, "Acme Cloud · RIVET", "CloudRivet and Cloud Rivet", `${APP_NAME} Cloud`];
    for (const app of ["Acme Cloud", "Cloud", "Pip Cloud", "Agents"]) {
      for (const name of [null, "Pip", "Pip Cloud"]) {
        nameHostedAgent(name, checkedAppName(app));
        for (const text of texts) {
          const once = rivetWords(text);
          expect(rivetWords(once), `${name} ${app}: ${text}`).toBe(once);
          expect(rivetWords(rivetWords(once)), `${name} ${app}: ${text}`).toBe(once);
        }
      }
    }
  });

  it("shows the stored name as a hosted agent's name, and as written on the owner's machine", () => {
    const stored = [`Updates from ${STORED_NAME}`, `Ask ${STORED_NAME} to fix`, `Last updated 2m ago by ${STORED_NAME}`, `${STORED_NAME.toUpperCase()} picked this up`];
    for (const text of stored) expect(rivetWords(text)).toBe(text);
    nameHostedAgent("Pip", "Acme Cloud");
    expect(stored.map(rivetWords)).toEqual(["Updates from Pip", "Ask Pip to fix", "Last updated 2m ago by Pip", "PIP picked this up"]);
    expect(rivetWords(`rivet-${STORED_NAME.toLowerCase()} and ${STORED_NAME.toUpperCase()}_TOKEN`)).toBe(`rivet-${STORED_NAME.toLowerCase()} and ${STORED_NAME.toUpperCase()}_TOKEN`);
  });

  it("names the agent and leaves the app's name a product's", () => {
    expect(rivetWords(`${APP_NAME} · Rivet is on it`)).toBe(`${APP_NAME} · Rivet is on it`);
    nameHostedAgent("Pip");
    expect(rivetWords(`${APP_NAME} · Rivet is on it`)).toBe(`${APP_NAME} · Pip is on it`);
    nameHostedAgent("Pip", "Acme Agents");
    expect(rivetWords(`${APP_NAME} · Rivet is on it`)).toBe("Acme Agents · Pip is on it");
  });
});

describe("hisOwnWords", () => {
  it("takes a typed line, and his plain line, as his own words", () => {
    expect(hisOwnWords({ text: "Ask Rivet to check", typed: true })).toBe(true);
    expect(hisOwnWords({ text: "Ask Rivet to check" })).toBe(true);
    expect(hisOwnWords({ text: "Approved: Rivet fix", typed: true })).toBe(true);
  });

  it("never takes a tap's line, a card answer, a Talk ask or a backlog Start work as his own words", () => {
    expect(hisOwnWords({ text: "Fix it: Rivet row" })).toBe(false);
    // Stop it names the chat as the board holds it (ID_PATTERN): any case, dots, underscores.
    for (const chat of ["this", "cache.fix", "Ops_fix", "Bolt", "ops-rivet-v2"]) expect(hisOwnWords({ text: `Stop ${chat}: Rivet cache warm-up` })).toBe(false);
    expect(hisOwnWords({ text: "Stop the Rivet deploy: it is broken" })).toBe(true);
    expect(hisOwnWords({ text: "Ask Rivet", card: "need-1" })).toBe(false);
    expect(hisOwnWords({ text: "Rivet check (ask a-12, from Talk)\n- one point\n- two" })).toBe(false);
    expect(hisOwnWords({ text: "Rivet check (ask a-12, from Talk)" })).toBe(false);
    expect(hisOwnWords({ text: "Start work on Rivet/rivet #42 (ask a-12). Brief a chat to take it. https://github.com/Rivet/rivet/issues/42" })).toBe(false);
  });

  it("keeps a line of his that only mentions Talk or an ask in his own words", () => {
    expect(hisOwnWords({ text: "Did Rivet see it (ask a-12, from Talk) yet?" })).toBe(true);
    expect(hisOwnWords({ text: "Rivet said\nsomething (ask a-12, from Talk)" })).toBe(true);
  });

  it("keeps a line with a tag the app filled in whole, so his words after it are never renamed with the tag", () => {
    expect(hisOwnWords({ text: "About “Rivet login” (card, PR #12): Rivet should keep this", typed: true })).toBe(true);
    expect(hisOwnWords({ text: "About “Nina” (worker, chat rivet-fix): Rivet check" })).toBe(true);
    expect(hisOwnWords({ text: "About “Nina” (worker, chat rivet-fix): Rivet check", card: "need-1" })).toBe(false);
  });
});

describe("hisWords", () => {
  it("is the whole line of his with no tag, null for a tap's, a card answer's or the server's", () => {
    expect(hisWords({ text: "Ask Rivet to check" })).toBe("Ask Rivet to check");
    expect(hisWords({ text: "  Ask Rivet", typed: true })).toBe("  Ask Rivet");
    expect(hisWords({ text: "Fix it: Rivet row" })).toBeNull();
    expect(hisWords({ text: "Ask Rivet", card: "need-1" })).toBeNull();
    expect(hisWords({ text: "Stop this: Rivet row" })).toBeNull();
  });

  it("is what follows the tags the app filled in: Discuss this, a worker sheet, Rivet's PR opener, Ask Rivet", () => {
    // Discuss this, typed in the box.
    expect(hisWords({ text: "About “Rivet login” (card, PR #12): Rivet should keep this", typed: true })).toBe("Rivet should keep this");
    // A worker sheet's message goes with no typed mark: its tag names the agent's worker.
    expect(hisWords({ text: "About “Rivet fixer” (worker, chat rivet-fix, card's PR #3, PRs #4 #5, in Rivet/other): do the Rivet bit" })).toBe("do the Rivet bit");
    expect(hisWords({ text: "About PR #14: approve this Rivet PR" })).toBe("approve this Rivet PR");
    // Ask Rivet, its title quoted, and as it was before (unquoted) up to the first dash.
    expect(hisWords({ text: "About Rivet/rivet #42: “Rivet — the login” — Rivet, look", typed: true })).toBe("Rivet, look");
    expect(hisWords({ text: "About Rivet/rivet #42: Rivet login — Rivet, look", typed: true })).toBe("Rivet, look");
    // Discuss this on two items stacks two tags.
    expect(hisWords({ text: "About “A Rivet” (card): About “B Rivet” (PR, PR #2): both Rivet", typed: true })).toBe("both Rivet");
    // A tag with nothing after it leaves none of his words.
    expect(hisWords({ text: "About “Rivet login” (card): ", typed: true })).toBe("");
    // The composer trims what it sends, so a tag sent alone has no space after it.
    expect(hisWords({ text: "About “Rivet login” (card):", typed: true })).toBe("");
    expect(hisWords({ text: "About PR #14:" })).toBe("");
    expect(hisWords({ text: "About Rivet/rivet #42: “Rivet crash” —", typed: true })).toBe("");
  });

  it("leaves none of his words in a quote cut inside a tag, the first or a later one", () => {
    const cut = (text: string) => hisCutWords({ text, typed: true }, true);
    for (const text of [
      "About “Rivet bridge drops the…",
      "About “Rivet login” (card, PR…",
      "About PR #1…",
      "About Rivet/rivet #42: “Rivet…",
      // An issue title with its own dash, cut inside its quotes.
      "About Rivet/rivet #42: “Rivet crash — Rivet monitor dies…",
      // An unquoted title from before 11 Dec, cut before its dash.
      "About Rivet/rivet #42: Rivet monitor drops long replies when the bridge reconnects after a sleep and the Rivet q…",
    ])
      expect(cut(text)).toBeNull();
    // An unquoted title's tag whole, his words after it cut: those stay his.
    expect(cut("About Rivet/rivet #42: Rivet login — Rivet, look at the bri…")).toBe("Rivet, look at the bri…");
    // Stacked tags, the cut inside the second.
    expect(cut("About “A” (card, PR #31): About “Rivet monitor drops long replies on sl…")).toBeNull();
    // Cut inside his own words after the tag, or a line of his that only starts like one: his words stay his.
    expect(cut("About “A” (card): Rivet keeps drop…")).toBe("Rivet keeps drop…");
    for (const text of ["About PR #14 — Rivet keeps dropping the bridge…", "About “Rivet” as a name, it…", "About Rivet: is it up…"]) expect(cut(text)).toBe(text);
    // Not cut: a line he ended in `…` himself is his as typed.
    expect(hisCutWords({ text: "About “Rivet bridge…", typed: true }, false)).toBe("About “Rivet bridge…");
  });

  it("reads an unquoted (legacy) Ask Rivet title only with words after its dash", () => {
    const text = "About Rivet/rivet #42: Rivet is down again —";
    expect(hisWords({ text, typed: true })).toBe(text);
    // Its title may open with a quoted word of its own.
    expect(hisWords({ text: "About Rivet/rivet #42: “Rivet” crash on wake — fix it", typed: true })).toBe("fix it");
  });

  it("keeps a line that only starts like a tag as his whole", () => {
    for (const text of ["About Rivet: is it up?", "About “this” we said: Rivet", "About PR 14: Rivet"]) expect(hisWords({ text })).toBe(text);
  });
});
