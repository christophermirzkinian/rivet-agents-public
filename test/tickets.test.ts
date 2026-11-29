import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Ask } from "../src/shared/asks.js";
import type { PullRequest, TimelineEvent } from "../src/shared/ops.js";
import type { TicketRecord, TicketsResponse } from "../src/shared/ticket.js";
import type { Worker } from "../src/shared/workers.js";
import { ticketAudit, ticketMedia, type AuditInput, type TicketAudit } from "../src/server/routes/tickets.js";
import { bearer, BOARD_TOKEN, BRIDGE_TOKEN, browser, fakeClock, startServer, type TestServer } from "./helpers.js";

const START = Date.parse("2026-11-29T00:00:00.000Z");
const REPO = "example-org/example-repo";
const OTHER = "example-org/other-repo";

let server: TestServer;
let clock: ReturnType<typeof fakeClock>;

beforeEach(async () => {
  clock = fakeClock(START);
  server = await startServer({}, { now: clock.now });
});

afterEach(async () => {
  await server.close();
});

function send(method: string, path: string, body?: unknown, headers: Record<string, string> = bearer(BOARD_TOKEN)): Promise<Response> {
  return fetch(`${server.base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

describe("tickets set from a chat's brief (rivet ticket set)", () => {
  it("keeps one ticket a chat in a repo, a set replacing only the fields it names", async () => {
    const put = await send("PUT", "/api/tickets", { chat: "ticket-metadata", title: "Chat tickets", plan: { lead: "Fill each field", points: ["PR bodies"] } });
    expect(put.status).toBe(201);
    clock.advance(60_000);
    const again = await send("PUT", "/api/tickets", { chat: "ticket-metadata", pr: 9360, problem: "Tickets show the chat's step line" });
    expect(again.status).toBe(200);
    const ticket: TicketRecord = {
      repo: REPO,
      chat: "ticket-metadata",
      title: "Chat tickets",
      plan: { lead: "Fill each field", points: ["PR bodies"] },
      pr: 9360,
      problem: "Tickets show the chat's step line",
      at: new Date(START + 60_000).toISOString(),
    };
    expect(await again.json()).toEqual({ ticket });
    const listed = await send("GET", "/api/tickets", undefined, browser(server.cookie()));
    expect(((await listed.json()) as TicketsResponse).tickets).toEqual([ticket]);
  });

  it("refuses the bridge's token, no token, and a field past its bound or on two lines", async () => {
    expect((await send("PUT", "/api/tickets", { chat: "a-chat", title: "t" }, bearer(BRIDGE_TOKEN))).status).toBe(401);
    expect((await send("GET", "/api/tickets", undefined, {})).status).toBe(401);
    expect((await send("PUT", "/api/tickets", { chat: "a-chat", title: "x".repeat(121) })).status).toBe(400);
    expect((await send("PUT", "/api/tickets", { chat: "a-chat", problem: "one\ntwo" })).status).toBe(400);
    expect((await send("PUT", "/api/tickets", { chat: "a-chat", plan: { lead: "p", points: ["1", "2", "3", "4", "5"] } })).status).toBe(400);
    expect((await send("PUT", "/api/tickets", { chat: "a-chat", repo: "someone/else", title: "t" })).status).toBe(400);
  });

  it("audits every open row: no chats at work and no PRs is no rows", async () => {
    const response = await send("GET", "/api/tickets/audit");
    expect(response.status).toBe(200);
    const audit = (await response.json()) as TicketAudit;
    expect(audit.rows).toEqual([]);
    expect(audit.counts).toEqual({ title: 0, description: 0, solution: 0, progress: 0, pictures: 0, outcome: 0 });
  });
});

describe("tickets set: the card's word rules", () => {
  it("refuses a field with a banned word and says why, and lets it through with the word allowed", async () => {
    const refused = await send("PUT", "/api/tickets", { chat: "a-chat", plan: { lead: "Fix it", points: ["It is live now"] } });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toMatch(/point 1: "live" breaks/);
    expect((await send("PUT", "/api/tickets", { chat: "a-chat", plan: { lead: "Fix it", points: ["It is live now"] }, allowWords: ["live"] })).status).toBe(201);
  });
});

describe("ticketAudit", () => {
  const worker = (over: Partial<Worker>): Worker => ({ id: "w", chat: "a-chat", repo: REPO, state: "working", ...over }) as Worker;
  const pr = (over: Partial<PullRequest>): PullRequest =>
    ({ repo: REPO, number: 9360, title: "Chat tickets", branch: "dev/ticket-metadata", author: "sam", draft: false, checks: { state: "pending" }, ...over }) as PullRequest;
  const readings = (prs: PullRequest[], queue: unknown[] = []) => ({ queue, prs }) as never;
  const merge = (number: number, at: string, over: Partial<TimelineEvent> = {}): TimelineEvent => ({ kind: "merged", at, repo: "example-repo", title: `PR ${number}`, number, ...over });
  const input = (over: Partial<AuditInput>): AuditInput => ({ chats: [], asks: [], readings: readings([]), timeline: [], needs: [], answered: [], tickets: [], hasMedia: () => true, now: START, ...over });
  const audit = (over: Partial<AuditInput>) => ticketAudit(input(over));

  it("names a chat with only its step line as missing its title, plan and description", () => {
    const got = audit({ chats: [worker({ doing: "reading the brief" })] });
    expect(got.rows).toEqual([{ id: "w", chat: "a-chat", repo: REPO, title: "reading the brief", gaps: ["title", "description", "solution"] }]);
    expect(got.counts.title).toBe(1);
  });

  it("fills a chat's row from its PR's body and the ticket it set, and a visual PR with no stills misses Pictures", () => {
    const tickets: TicketRecord[] = [{ repo: REPO, chat: "a-chat", problem: "Why", at: new Date(START).toISOString() }];
    const open = pr({ ticket: { plan: { lead: "Plan", points: [] }, visual: true, rounds: 2 } });
    const got = audit({ chats: [worker({ branch: "dev/ticket-metadata" })], readings: readings([open]), tickets });
    expect(got.rows).toEqual([{ id: "w", chat: "a-chat", repo: REPO, pr: 9360, title: "Chat tickets", gaps: ["pictures"] }]);
  });

  it("lists an open PR no chat holds as its own row, and a merged one with no outcome text falls back to its title", () => {
    const ask = { id: "a-1", words: "Fix the banner", who: "owner", chat: "banner", createdAt: new Date(START).toISOString(), prs: [9361], repo: REPO, stage: "deploying", timeline: [], dueHistory: [] } as unknown as Ask;
    const timeline = [merge(9361, new Date(START).toISOString(), { title: "Lobby fixed" })];
    const got = audit({ chats: [worker({ id: "w2", chat: "banner", prs: [9361] })], asks: [ask], readings: readings([pr({ number: 9362, title: "Free PR", branch: "x" })]), timeline });
    expect(got.rows.map((row) => [row.id, row.title, row.gaps])).toEqual([
      ["w2", "Fix the banner", ["solution"]],
      [`pr:${REPO}#9362`, "Free PR", ["description", "solution"]],
    ]);
  });

  it("has the map's rows: no row for an idle chat with nothing under way or the monitor, one for a queue entry with no terminal and a PR just merged", () => {
    const at = new Date(START - 60_000).toISOString();
    const got = audit({
      chats: [worker({ id: "idle", chat: "idle-chat", state: "idle" }), worker({ id: "mon", chat: "monitor", rivet: true, state: "idle" })],
      readings: readings([], [
        { repo: REPO, chat: "queued-chat", branch: "b-queued" },
        { repo: REPO, chat: "monitor" },
      ]),
      timeline: [merge(9370, at, { branch: "b-merged" }), merge(9371, new Date(START - 3 * 3600_000).toISOString())],
    });
    expect(got.rows.map((row) => row.id)).toEqual([`queue:${REPO}/queued-chat`, `merged:${REPO}#9370`]);
  });

  it("reads a row's cards as the sheet does: answered ones too, and a before or poster image is a picture", () => {
    const since = new Date(START).toISOString();
    const plan = { id: "c1", kind: "plan", title: "Pick", chat: "a-chat", since, media: { before: { sha256: "a".repeat(64), type: "image/png" } } };
    const open = pr({ ticket: { visual: true } });
    const got = audit({
      chats: [worker({ branch: "dev/ticket-metadata" })],
      readings: readings([open]),
      answered: [{ card: plan as never, reply: { id: "r1", at: since } as never }],
    });
    expect(got.rows[0]!.gaps).toEqual(["description"]);
  });

  it("keeps a merged PR's ticket: its description, solution and its summary as the outcome", () => {
    const at = new Date(START - 60_000).toISOString();
    const timeline = [merge(9380, at, { title: "Merged work", ticket: { problem: "Why", plan: { lead: "How", points: [] }, summary: "What it did" } })];
    const got = audit({ timeline });
    expect(got.rows).toEqual([{ id: `merged:${REPO}#9380`, chat: "pr-9380", repo: REPO, pr: 9380, title: "Merged work", gaps: [] }]);
  });

  it("drops a merge a deploy or ship says went out, as the map does", () => {
    const at = new Date(START - 60_000).toISOString();
    const shipped: TimelineEvent = { kind: "shipped", at, repo: "example-repo", title: "Shipped", number: 9381 };
    expect(audit({ timeline: [merge(9381, at), shipped] }).rows).toEqual([]);
    expect(audit({ timeline: [merge(9382, at, { mergeSha: "abc1234def" }), { kind: "deploy", at, repo: "example-repo", title: "Rivet v9", sha: "abc1234" }] }).rows).toEqual([]);
  });

  it("matches an ask's PR in the ask's own repo, and not one merged before the ask was made", () => {
    const createdAt = new Date(START - 10 * 60_000).toISOString();
    const ask = { id: "a-2", words: "Fix the OTHER banner", who: "owner", chat: "a-chat", createdAt, prs: [21], repo: OTHER, stage: "building", timeline: [], dueHistory: [] } as unknown as Ask;
    const here = pr({ number: 21, title: "Same number here", author: "someone" });
    const there = pr({ repo: OTHER, number: 21, title: "OTHER banner", branch: "other/banner", author: "someone" });
    const chat = worker({ project: OTHER });
    expect(audit({ chats: [chat], asks: [ask], readings: readings([here, there]) }).rows).toEqual([expect.objectContaining({ id: "w", repo: REPO, pr: 21 })]);
    expect(audit({ chats: [chat], asks: [ask], readings: readings([here]) }).rows[0]).not.toHaveProperty("pr");
    const early = audit({ chats: [worker({})], asks: [{ ...ask, repo: REPO }], timeline: [merge(21, new Date(START - 20 * 60_000).toISOString())] });
    expect(early.rows.map((row) => [row.id, row.pr])).toEqual([["w", undefined], [`merged:${REPO}#21`, 21]]);
  });

  it("gives a push-queue row the ask the map gives it", () => {
    const ask = { id: "a-7", words: "Fix the queue sheet", who: "owner", chat: "queued-chat", createdAt: new Date(START - 60_000).toISOString(), prs: [], repo: REPO, stage: "building", timeline: [], dueHistory: [] } as unknown as Ask;
    const got = audit({ asks: [ask], readings: readings([], [{ repo: REPO, chat: "queued-chat", branch: "b-queued" }]) });
    expect(got.rows.map((row) => [row.id, row.title])).toEqual([[`queue:${REPO}/queued-chat`, "Fix the queue sheet"]]);
  });

  it("counts a card's picture only while the media store has it, and pins the shown cards' images", () => {
    const since = new Date(START).toISOString();
    const sha = "b".repeat(64);
    const plan = { id: "c2", kind: "plan", title: "Pick", chat: "a-chat", since, media: { before: { sha256: sha, type: "image/png" } } };
    const over = { chats: [worker({ branch: "dev/ticket-metadata" })], readings: readings([pr({ ticket: { visual: true } })]), answered: [{ card: plan as never, reply: { id: "r2", at: since } as never }] };
    expect(audit({ ...over, hasMedia: () => false }).rows[0]!.gaps).toContain("pictures");
    expect(audit({ ...over, hasMedia: (one) => one === sha }).rows[0]!.gaps).not.toContain("pictures");
    expect([...ticketMedia(input(over))]).toEqual([sha]);
    expect([...ticketMedia(input({ ...over, chats: [] , readings: readings([]) }))]).toEqual([]);
  });

  const askOf = (over: Partial<Ask>) =>
    ({ id: "a-20", words: "The ask's words", who: "owner", chat: "a-chat", createdAt: new Date(START - 3600_000).toISOString(), prs: [], repo: REPO, stage: "building", timeline: [], dueHistory: [], ...over }) as unknown as Ask;

  it("reads a chat's merged PR off the whole timeline, past the half hour the map moves it for", () => {
    const timeline = [merge(9390, new Date(START - 40 * 60_000).toISOString(), { title: "Merged a while ago", ticket: { problem: "Why", plan: { lead: "How", points: [] }, summary: "Done" } })];
    const got = audit({ chats: [worker({})], asks: [askOf({ prs: [9390] })], timeline });
    expect(got.rows).toEqual([expect.objectContaining({ id: "w", pr: 9390 })]);
    expect(got.rows[0]!.gaps).not.toContain("description");
  });

  it("takes a chat's PRs from its newest ask, not its own list as well", () => {
    const got = audit({ chats: [worker({ prs: [9391] })], asks: [askOf({ prs: [9392] })], readings: readings([pr({ number: 9391, title: "Chat's old PR", author: "someone" }), pr({ number: 9392, title: "Ask's PR", author: "someone" })]) });
    expect(got.rows[0]).toEqual(expect.objectContaining({ id: "w", pr: 9392 }));
  });

  it("finds a saved ticket by each PR in its own repo", () => {
    const at = new Date(START).toISOString();
    const elsewhere: TicketRecord = { repo: OTHER, chat: "other-chat", pr: 21, title: "OTHER's ticket", at };
    const here: TicketRecord = { repo: REPO, chat: "other-chat", pr: 21, title: "This repo's ticket", at };
    const row = (tickets: TicketRecord[]) => audit({ chats: [worker({ prs: [21] })], tickets }).rows[0]!.title;
    expect(row([elsewhere])).not.toBe("OTHER's ticket");
    expect(row([elsewhere, here])).toBe("This repo's ticket");
  });

  it("gives a queue row and a PR row the map's what, so a title naming an ask links it", () => {
    const queued = askOf({ id: "a-9", chat: "elsewhere", words: "Fix the queued thing" });
    const viaQueue = audit({ asks: [queued], readings: readings([pr({ number: 9396, title: "Queued fix (a-9)", author: "someone", branch: "q" })], [{ repo: REPO, chat: "queued-chat", pr: 9396 }]) });
    expect(viaQueue.rows.map((one) => [one.id, one.title])).toEqual([[`queue:${REPO}/queued-chat`, "Fix the queued thing"]]);
    const viaPr = audit({ asks: [askOf({ id: "a-10", chat: "elsewhere", words: "Tidy the banner" })], readings: readings([pr({ number: 9397, title: "Tidy (a-10)", branch: "t" })]) });
    expect(viaPr.rows.map((one) => [one.id, one.title])).toEqual([[`pr:${REPO}#9397`, "Tidy the banner"]]);
  });

  it("pins the cards of every ask a row links, not only the one it shows", () => {
    const sha = "c".repeat(64);
    const older = askOf({ id: "a-30", createdAt: new Date(START - 2 * 3600_000).toISOString() });
    const newer = askOf({ id: "a-31" });
    const card = { id: "c3", kind: "plan", title: "Pick", chat: "a-chat", askId: "a-30", since: older.createdAt, media: { before: { sha256: sha, type: "image/png" } } };
    expect([...ticketMedia(input({ chats: [worker({})], asks: [older, newer], needs: [card as never] }))]).toEqual([sha]);
  });

  it("counts Pictures and the plan card from every linked ask's cards, as the sheet merges them", () => {
    const older = askOf({ id: "a-32", createdAt: new Date(START - 2 * 3600_000).toISOString(), prs: [9360] });
    const newer = askOf({ id: "a-33", prs: [9360] });
    const card = { id: "c4", kind: "plan", title: "Pick", chat: "a-chat", askId: "a-32", since: older.createdAt, media: { before: { sha256: "d".repeat(64), type: "image/png" } } };
    const got = audit({ chats: [worker({})], asks: [older, newer], needs: [card as never], readings: readings([pr({ ticket: { visual: true } })]) });
    expect(got.rows[0]!.gaps).not.toContain("pictures");
    expect(got.rows[0]!.gaps).not.toContain("solution");
  });
});
