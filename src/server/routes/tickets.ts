import { z } from "zod";

import { ANSWERED_KEEP_MS, MAX_ANSWERED } from "../../shared/answered.js";
import { PLAN } from "../../shared/answers.js";
import { linkedAsks, mergedBefore, movingMerges, prWhat, shownAsk } from "../../shared/ask-links.js";
import { askPrRepo, asksOfChat, newestAskOf, sameRepo, signalRepo, stageSignal, workerOfAsk, type StageReadings } from "../../shared/ask-stages.js";
import { ASK_PAGE_MAX, isFinished, type Ask } from "../../shared/asks.js";
import { CHAT_PATTERN, type Board, type Need, type Reply } from "../../shared/board.js";
import type { PullRequest, TimelineEvent } from "../../shared/ops.js";
import { chatName } from "../../shared/names.js";
import { isKnownRepo, KNOWN_REPOS, NO_REPO } from "../../shared/repos.js";
import { isWorking } from "../../shared/summary.js";
import {
  cardImages,
  heldCards,
  MAX_TICKETS,
  TICKET_LEAD_MAX,
  TICKET_OUTCOME_MAX,
  TICKET_POINT_MAX,
  TICKET_POINTS_MAX,
  TICKET_PROBLEM_MAX,
  TICKET_TITLE_MAX,
  askDoneLine,
  ticketCards,
  ticketGaps,
  ticketOf,
  ticketTitle,
  type TicketField,
  type TicketRecord,
  type TicketsResponse,
  type TicketSources,
} from "../../shared/ticket.js";
import type { Worker } from "../../shared/workers.js";
import { stageReadings } from "../asks/stages.js";
import { hasBearer, json, readJson, requireBearer } from "../httputil.js";
import { OpsStore } from "../ops/store.js";
import { buildTimeline } from "../ops/view.js";
import { parseRedacted } from "../redact.js";
import type { RouteDeps, Router } from "./router.js";

// The tickets chats set from their briefs (`rivet ticket set`), and the audit of every open row's ticket
// (`rivet ticket audit`): which fields are still empty after the fallbacks the chat sheet uses (shared/ticket.ts).

const BODY_MAX = 8 * 1024;
const LINE = /^[^\x00-\x1f\x7f-\x9f؜‎‏‪-‮⁦-⁩\p{Zl}\p{Zp}]+$/u;
const line = (max: number) => z.string().trim().min(1).max(max).regex(LINE, "one line, no control characters");

export const ticketPutSchema = z
  .object({
    repo: z.string().refine(isKnownRepo, "unknown repo").optional(),
    chat: z.string().regex(CHAT_PATTERN),
    pr: z.number().int().positive().max(1_000_000_000).optional(),
    title: line(TICKET_TITLE_MAX).optional(),
    problem: line(TICKET_PROBLEM_MAX).optional(),
    plan: z.object({ lead: line(TICKET_LEAD_MAX), points: z.array(line(TICKET_POINT_MAX)).max(TICKET_POINTS_MAX) }).strict().optional(),
    outcome: line(TICKET_OUTCOME_MAX).optional(),
    /** Words the card rules would refuse that this set may use, as the CLI's `--allow-word`. */
    allowWords: z.array(z.string().min(1).max(60)).max(20).optional(),
  })
  .strict();

export interface AuditRow {
  id: string;
  chat: string;
  repo: string;
  pr?: number;
  title: string;
  gaps: TicketField[];
}

export interface AuditInput {
  chats: readonly Worker[];
  asks: readonly Ask[];
  readings: Omit<StageReadings, "prs" | "merged"> & { prs: PullRequest[] };
  /** The Ops timeline's events: its merges, and the deploys and ships that say one went out. */
  timeline: readonly TimelineEvent[];
  needs: Board["needs"];
  answered: readonly { card: Need; reply: Reply }[];
  tickets: readonly TicketRecord[];
  /** Whether the media store still has the file: a picture it lost is not one the sheet can show. */
  hasMedia: (sha: string) => boolean;
  now: number;
}

export interface TicketAudit {
  rows: AuditRow[];
  /** How many rows each field is empty on. */
  counts: Record<TicketField, number>;
}

const BANNED = { word: "live", rule: "the copy rules", replacement: "shipped" };

/** The card's word rules: the refusal for the labelled texts, or null. */
function wordRefusal(fields: [string, string | undefined][], allow: string[] = []): string | null {
  if (allow.some((word) => word.toLowerCase() === BANNED.word)) return null;
  const lines = fields.flatMap(([label, text]) =>
    text?.match(/\blive\b/i) ? [`${label}: "${BANNED.word}" breaks ${BANNED.rule}; say "${BANNED.replacement}" instead, or --allow-word ${BANNED.word} if it is meant`] : [],
  );
  return lines.length ? `refused, nothing was sent:\n  ${lines.join("\n  ")}` : null;
}

const FIELDS: readonly TicketField[] = ["title", "description", "solution", "progress", "pictures", "outcome"];
/** The owner's GitHub login: as the map, a PR of anyone else's with no chat is not a row (web/src/views/desks.ts). */
const OWN_AUTHOR = "sam";

export function register(router: Router): void {
  const { config, requireSession, now } = router.deps;
  const ops = new OpsStore(config.dataDir);
  router.onClose(() => ops.close());
  const list = (): TicketRecord[] => ops.get("tickets") ?? [];
  const readable = (request: Parameters<typeof requireSession>[0]) => {
    if (!hasBearer(request, config.boardTokenDigest)) requireSession(request);
  };

  router.on("GET", "/api/tickets", ({ request, response }) => {
    readable(request);
    const body: TicketsResponse = { tickets: list() };
    json(response, 200, body);
  });

  // A set replaces the fields it names and keeps the rest; one chat in one repo has one ticket.
  router.on("PUT", "/api/tickets", async ({ request, response }) => {
    requireBearer(request, config.boardTokenDigest);
    const parsed = parseRedacted(ticketPutSchema, await readJson(request, BODY_MAX));
    if (!parsed.success) {
      json(response, 400, { error: "invalid ticket", issues: parsed.error.issues.slice(0, 20) });
      return;
    }
    const { repo = NO_REPO, chat, allowWords, ...fields } = parsed.data;
    // The owner reads these on the chat's sheet, so they pass the card's word rules, whoever sends them.
    const words = wordRefusal(
      [["title", fields.title], ["problem", fields.problem], ["plan", fields.plan?.lead], ...(fields.plan?.points ?? []).map((point, i): [string, string] => [`point ${i + 1}`, point]), ["outcome", fields.outcome]],
      allowWords,
    );
    if (words) {
      json(response, 400, { error: words });
      return;
    }
    const at = now();
    const tickets = list();
    const known = tickets.find((one) => one.repo === repo && one.chat === chat);
    const ticket: TicketRecord = { ...known, repo, chat, ...fields, at: at.toISOString() };
    const rest = tickets.filter((one) => one !== known);
    if (!known && rest.length >= MAX_TICKETS) rest.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).shift();
    ops.put("tickets", [...rest, ticket], at);
    json(response, known ? 200 : 201, { ticket });
  });

  router.on("GET", "/api/tickets/audit", ({ request, response }) => {
    readable(request);
    json(response, 200, ticketAudit(auditInput(router.deps, now(), list())));
  });
}

/** What the audit reads, as the map does now: the open asks, the queue and PRs, the timeline's merges, and the cards. */
export function auditInput(deps: Pick<RouteDeps, "store" | "workers" | "ops">, at: Date, tickets: readonly TicketRecord[]): AuditInput {
  const { store, workers, ops } = deps;
  const board = store.getBoard()?.board ?? null;
  const needs = board?.needs ?? [];
  const open = new Set(needs.map((need) => need.id));
  const read = stageReadings(store, ops.get("github"), null, at);
  return {
    chats: workers().workers,
    asks: store.listAsks({ limit: ASK_PAGE_MAX }).filter((ask) => !isFinished(ask.stage)),
    readings: { queue: read.queue, prs: (ops.get("github")?.prs ?? []).filter((pr) => read.prs.includes(pr)) },
    timeline: buildTimeline({ now: at, merged: ops.get("merged") ?? [], fly: ops.get("fly"), board }).days.flatMap((day) => day.events),
    needs,
    answered: store
      .keptAnswered(new Date(at.getTime() - ANSWERED_KEEP_MS).toISOString(), MAX_ANSWERED)
      .filter(({ card }) => !open.has(card.id))
      .map(({ card, reply }) => ({ card, reply })),
    tickets,
    hasMedia: (sha) => store.hasMedia(sha),
    now: at.getTime(),
  };
}

const prKey = (repo: string, number: number) => `${(KNOWN_REPOS.find((one) => sameRepo(one, repo)) ?? repo).toLowerCase()}#${number}`;

/**
 * Every row the map has, each with its gaps. The map's own builder (web/src/views/desks.ts `underWay`) reads the app's
 * state, so this is its rule read from the server's: a chat at work, waiting, holding an open card or with an open ask
 * past queued or a PR or queue signal short of deploying; a push-queue entry whose chat has no terminal (bar the
 * monitor's); each of the owner's open, ready PRs no row holds; and a merge the map still shows (movingMerges) no row
 * holds. A row's cards are its ask's or chat's, open and answered (ticketCards), as the chat sheet reads them.
 */
export function ticketAudit(input: AuditInput): TicketAudit {
  const { rows } = auditRows(input);
  const counts = Object.fromEntries(FIELDS.map((field) => [field, rows.filter((one) => one.gaps.includes(field)).length])) as Record<TicketField, number>;
  return { rows, counts };
}

/** The images of the cards the map's rows show now, answered ones too, every linked ask's: the media store keeps them while they do. */
export function ticketMedia(input: AuditInput): Set<string> {
  return auditRows(input).shas;
}

type RowOf = Pick<Worker, "id" | "chat" | "repo" | "project" | "what" | "doing" | "prs" | "branch" | "state" | "startedAt">;

function auditRows(input: AuditInput): { rows: AuditRow[]; shas: Set<string> } {
  const { chats, asks, timeline, needs, answered, tickets, hasMedia, now } = input;
  const readings = { ...input.readings, merged: movingMerges(timeline, now) };
  const merges = timeline.filter((one) => one.kind === "merged");
  const shas = new Set<string>();
  const rows: AuditRow[] = [];
  const taken = new Set<string>();
  const openCards = new Set(needs.map((need) => need.id));
  const signalOf = (w: Pick<Worker, "chat" | "repo" | "prs" | "branch">, ask: Ask | undefined) =>
    stageSignal({ chat: w.chat, repos: ask ? [askPrRepo(ask, w), w.repo] : [w.repo], prs: ask?.prs ?? w.prs ?? [], ...(w.branch ? { branch: w.branch } : {}), ...(ask ? { since: ask.createdAt } : {}) }, readings);
  // An ask's PRs, bar a merge from before the ask (named for context), and the PR its signal joined by.
  const claim = (w: Pick<Worker, "repo" | "prs" | "project">, ask: Ask | undefined, signal: ReturnType<typeof stageSignal>) => {
    const repo = ask ? askPrRepo(ask, w) : w.repo;
    const before = (pr: number) => readings.merged.some((one) => one.number === pr && sameRepo(one.repo, repo) && mergedBefore(one.at, ask?.createdAt));
    for (const pr of ask ? ask.prs.filter((one) => !before(one)) : (w.prs ?? [])) taken.add(prKey(repo, pr));
    if (signal?.pr !== undefined) taken.add(prKey(signal.open?.repo ?? signal.entry?.repo ?? w.repo, signal.pr));
  };
  const cardsOf = (ask: Ask | undefined, w: RowOf, tied = false) =>
    ticketCards(ask, tied ? "" : (ask?.chat ?? w.chat), ask ? [askPrRepo(ask, w), w.project, w.repo] : [w.project, w.repo], needs, answered, w.startedAt);
  // As the sheet reads a row (web/src/views/desks.ts peekFacts, chat-peek.ts Ticket): its PRs are its chat's newest ask's,
  // else its own, with the one its signal joined by; its open PR by number, else a chat's by its branch; else its merge
  // on the whole timeline, bar one from before the ask it shows. Its cards are those its linked asks hold (heldCards);
  // every linked ask's stay in the media store.
  const row = (w: RowOf) => {
    const own = newestAskOf(w, asks);
    const ask = shownAsk(w, asks, chats, readings.merged);
    const signal = signalOf(w, own);
    const prs = [
      ...(own ? own.prs.map((number) => ({ number, repo: askPrRepo(own, w) })) : (w.prs ?? []).map((number) => ({ number, repo: w.repo }))),
      ...(signal?.pr !== undefined ? [{ number: signal.pr, repo: KNOWN_REPOS.find((one) => sameRepo(one, signalRepo(signal) ?? w.repo)) ?? w.repo }] : []),
    ];
    const names = (one: { number?: number; repo: string }) => prs.some((each) => each.number === one.number && sameRepo(each.repo, one.repo));
    const pr = readings.prs.find(names) ?? (w.branch !== undefined && !w.id.includes(":") ? readings.prs.find((one) => one.branch === w.branch && sameRepo(one.repo, w.repo)) : undefined);
    const merged = pr ? undefined : merges.find((one) => names(one) && !mergedBefore(one.at, ask?.createdAt));
    if (pr) taken.add(prKey(pr.repo, pr.number));
    const linked = linkedAsks(w, asks, chats, readings.merged);
    const cards = heldCards(w, ask, linked.length ? linked : ask ? [ask] : [], (one, tied) => cardsOf(one, w, tied));
    const images = cards.flatMap(({ card }) => cardImages(card).map((ref) => ref.sha256));
    for (const sha of images) shas.add(sha);
    for (const one of linked) for (const { card } of cardsOf(one, w)) for (const ref of cardImages(card)) shas.add(ref.sha256);
    const pictures = new Set(images.filter(hasMedia)).size;
    const sources: TicketSources = {
      ...(ask ? { ask: { ...(ask.short ? { short: ask.short } : {}), words: ask.words, ...(ask.why ? { why: ask.why } : {}), stage: ask.stage, ...(() => {
        const done = askDoneLine(ask);
        return done ? { done } : {};
      })() } } : {}),
      ...(() => {
        const ticket = ticketOf(tickets, { repo: w.repo, chat: w.chat, prs });
        return ticket ? { ticket } : {};
      })(),
      ...(pr ? { pr: { title: pr.title, checks: pr.checks.state, ...(pr.ticket ? { ticket: pr.ticket } : {}) } } : {}),
      ...(merged ? { merged: { title: merged.title, ...(merged.ticket ? { ticket: merged.ticket } : {}) } } : {}),
      worker: { chat: w.chat, ...(w.what ? { what: w.what } : {}), ...(w.doing ? { doing: w.doing } : {}), working: w.state === "working" },
      planCard: cards.some(({ card }) => card.kind === PLAN),
      pictures,
    };
    rows.push({ id: w.id, chat: w.chat, repo: w.repo, ...(pr ? { pr: pr.number } : merged?.number !== undefined ? { pr: merged.number } : {}), title: ticketTitle(sources).text, gaps: ticketGaps(sources) });
  };
  // A row with no terminal names its chat's filed repo as its project, as the map's noTerminal does.
  const filed = (chat: string, repo: string) => {
    const project = asks.find((one) => one.chat === chat)?.repo;
    return project && project !== repo ? { project } : {};
  };
  const monitor = chats.find((w) => w.rivet)?.chat;
  for (const w of chats) {
    const ask = w.rivet ? undefined : newestAskOf(w, asks);
    const signal = w.rivet ? null : signalOf(w, ask);
    const live = isWorking(w) || (!w.rivet && (w.state === "waiting" || asksOfChat(w, asks).some((one) => one.cardId !== undefined && openCards.has(one.cardId))));
    if (!live && (w.rivet || !((ask && ask.stage !== "queued") || (signal && signal.stage !== "deploying")))) continue;
    claim(w, ask, signal);
    row(w);
  }
  for (const entry of readings.queue) {
    if (entry.chat === monitor || chats.some((w) => w.chat === entry.chat && w.repo === entry.repo)) continue;
    const open = entry.pr ?? readings.prs.find((pr) => entry.branch !== undefined && pr.branch === entry.branch && sameRepo(pr.repo, entry.repo))?.number;
    const repo = KNOWN_REPOS.find((one) => sameRepo(one, entry.repo)) ?? NO_REPO;
    if (open !== undefined) taken.add(prKey(repo, open));
    const title = readings.prs.find((pr) => pr.number === open && sameRepo(pr.repo, entry.repo))?.title ?? chatName(entry.chat);
    const w = { id: `queue:${entry.repo}/${entry.chat}`, chat: entry.chat, repo, ...filed(entry.chat, repo), ...(entry.branch ? { branch: entry.branch } : {}), ...(open ? { prs: [open], what: prWhat(open, title) } : {}), state: "idle" as const };
    const ask = shownAsk(w, asks, chats, readings.merged);
    if (ask) claim(w, ask, null);
    row(w);
  }
  const prRow = (id: string, number: number, prRepo: string, title: string, branch: string | undefined, mergedAt?: string) => {
    const repo = KNOWN_REPOS.find((one) => sameRepo(one, prRepo)) ?? NO_REPO;
    if (taken.has(prKey(repo, number))) return;
    taken.add(prKey(repo, number));
    const named = asks.find((one) => one.chat && one.prs.includes(number) && sameRepo(askPrRepo(one, workerOfAsk(one, chats)), repo));
    const newest = named?.chat !== undefined && newestAskOf({ chat: named.chat, repo: named.repo ?? repo }, asks)?.id === named.id;
    const ask = newest && !(mergedAt !== undefined && mergedBefore(mergedAt, named.createdAt)) ? named : undefined;
    if (ask) claim({ repo, prs: [number] }, ask, null);
    const chat = ask?.chat ?? `pr-${number}`;
    row({ id, chat, repo, ...filed(chat, repo), prs: [number], ...(branch ? { branch } : {}), what: prWhat(number, title), state: "idle" });
  };
  for (const pr of readings.prs) if (!pr.draft && pr.author === OWN_AUTHOR) prRow(`pr:${pr.repo}#${pr.number}`, pr.number, pr.repo, pr.title, pr.branch);
  for (const one of readings.merged) {
    const repo = KNOWN_REPOS.find((each) => sameRepo(each, one.repo)) ?? one.repo;
    const title = merges.find((event) => event.number === one.number && sameRepo(event.repo, one.repo))?.title ?? "";
    prRow(`merged:${repo}#${one.number}`, one.number, repo, title, one.branch, one.at);
  }
  return { rows, shas };
}
