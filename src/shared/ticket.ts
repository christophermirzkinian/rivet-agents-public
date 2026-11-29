// A chat's ticket, filled from what the app already has, so every ticket carries its plan, progress, stills, description
// and solution. Each field takes the first source that has it; the chat sheet and `rivet ticket audit` both read it through these pickers. No zod here, so the web app can
// import it (the write's schema is in src/server/routes/tickets.ts).

import { asksOfChat } from "./ask-stages.js";
import type { Ask, AskStage } from "./asks.js";
import type { MediaRef, Need, Reply } from "./board.js";
import type { ChecksState } from "./ops.js";
import type { Worker } from "./workers.js";

export const TICKET_TITLE_MAX = 120;
export const TICKET_PROBLEM_MAX = 300;
export const TICKET_LEAD_MAX = 300;
export const TICKET_POINT_MAX = 200;
export const TICKET_POINTS_MAX = 4;
export const TICKET_OUTCOME_MAX = 300;
export const MAX_TICKETS = 300;

export interface TicketPlan {
  lead: string;
  points: string[];
}

/** What the bridge reads from a PR's body and comments (bridge/lib/ops/pr-ticket.mjs), while open and once merged. */
export interface PrTicket {
  problem?: string;
  plan?: TicketPlan;
  outcome?: string;
  /** The body's lead: its opening paragraph, else its changes' lead, for an Outcome when it has no Outcome section. */
  summary?: string;
  /** The body's stills, in Rivet's media store. */
  images?: { sha256: string; type: string }[];
  /** How many self-review evidence comments it has. */
  rounds?: number;
  /** Its diff touches a screen: web or client code, or CSS. */
  visual?: true;
}

/** A ticket a chat set by hand from its brief (`rivet ticket set`), for work with no PR yet or a PR body with gaps. */
export interface TicketRecord {
  repo: string;
  chat: string;
  pr?: number;
  title?: string;
  problem?: string;
  plan?: TicketPlan;
  outcome?: string;
  at: string;
}

export interface TicketsResponse {
  tickets: TicketRecord[];
}

/** Where a field came from, as the sheet's asides say it. */
export type TicketFrom = "ask" | "record" | "plan-card" | "ticket" | "pr" | "what" | "doing" | "chat" | "merged";

export const FROM_WORDS: Partial<Record<TicketFrom, string>> = {
  "plan-card": "your pick",
  ticket: "from the brief",
  pr: "from the PR",
};

/** What a row's ticket is read from: each part optional, as a row has it. */
export interface TicketSources {
  ask?: { short?: string; words: string; why?: string; stage: AskStage; done?: string };
  /** An ops record's cause describes it (opsRecordOf). */
  record?: boolean;
  ticket?: TicketRecord;
  pr?: { title: string; ticket?: PrTicket; checks?: ChecksState };
  merged?: { title: string; ticket?: PrTicket };
  /** It went out: a deploy or shipped event for its merge. */
  deployed?: boolean;
  worker: { what?: string; doing?: string; chat: string; working?: boolean };
  planCard?: boolean;
  /** Pictures on its cards. */
  pictures?: number;
}

const has = (text: string | undefined): text is string => !!text && text.trim() !== "";

/** The PR body's ticket: the open PR's, else the merged one's. */
export const bodyTicket = (s: Pick<TicketSources, "pr" | "merged">): PrTicket | undefined => s.pr?.ticket ?? s.merged?.ticket;

/** An ask's done line: the note on the newest move of its timeline to live or done. */
export function askDoneLine(ask: { timeline: readonly { stage?: AskStage; note?: string }[] }): string | undefined {
  for (let i = ask.timeline.length - 1; i >= 0; i--) {
    const event = ask.timeline[i]!;
    if ((event.stage === "shipped" || event.stage === "done") && has(event.note)) return event.note.trim();
  }
  return undefined;
}

/** A PR title with no `#123 ` in front. */
export const prTitleText = (title: string) => title.replace(/^#\d+\s+/, "");

/** The title's source: its ask, the ticket set, its PR's title, then the chat's own lines, then its name. */
export function ticketTitle(s: TicketSources): { text: string; from: TicketFrom } {
  if (s.ask) return { text: has(s.ask.short) ? s.ask.short : s.ask.words, from: "ask" };
  if (has(s.ticket?.title)) return { text: s.ticket.title, from: "ticket" };
  const pr = s.pr?.title ?? s.merged?.title;
  if (has(pr)) return { text: prTitleText(pr), from: "pr" };
  if (has(s.worker.what)) return { text: s.worker.what, from: "what" };
  if (has(s.worker.doing)) return { text: s.worker.doing, from: "doing" };
  return { text: s.worker.chat, from: "chat" };
}

/** The Description's source past the ask and ops record (which the sheet draws itself): the PR body's problem, then the ticket's. */
export function ticketProblem(s: Pick<TicketSources, "ask" | "record" | "ticket" | "pr" | "merged">): { text: string; from: TicketFrom } | null {
  if (s.ask) return { text: s.ask.why ?? s.ask.words, from: "ask" };
  if (s.record) return { text: "", from: "record" };
  const body = bodyTicket(s);
  if (has(body?.problem)) return { text: body.problem, from: "pr" };
  if (has(s.ticket?.problem)) return { text: s.ticket.problem, from: "ticket" };
  return null;
}

/** The Solution past a plan card: the ticket's plan, then the PR body's. */
export function ticketPlan(s: Pick<TicketSources, "ticket" | "pr" | "merged">): { plan: TicketPlan; from: TicketFrom } | null {
  if (s.ticket?.plan) return { plan: s.ticket.plan, from: "ticket" };
  const body = bodyTicket(s);
  if (body?.plan) return { plan: body.plan, from: "pr" };
  return null;
}

/** Whether the work is finished: merged, or its ask live or done. */
export const ticketFinished = (s: Pick<TicketSources, "ask" | "merged">) => !!s.merged || s.ask?.stage === "shipped" || s.ask?.stage === "done";

/**
 * The Outcome, once finished: the ask's done line, the ticket's, the PR body's Outcome section, its summary, then the
 * merged PR's title.
 */
export function ticketOutcome(s: TicketSources): { text: string; from: TicketFrom } | null {
  if (!ticketFinished(s)) return null;
  if (has(s.ask?.done)) return { text: s.ask.done, from: "ask" };
  if (has(s.ticket?.outcome)) return { text: s.ticket.outcome, from: "ticket" };
  const body = bodyTicket(s);
  if (has(body?.outcome)) return { text: body.outcome, from: "pr" };
  if (has(body?.summary)) return { text: body.summary, from: "pr" };
  if (has(s.merged?.title)) return { text: prTitleText(s.merged.title), from: "merged" };
  return null;
}

export type StepState = "done" | "now" | "todo";
export interface ProgressStep {
  key: "planned" | "building" | "review" | "ci" | "merged" | "deployed" | "checked";
  label: string;
  state: StepState;
}

/**
 * The Progress steps, each from a reading the app has: an ask, plan card or plan for Planned; the chat at work or a PR
 * for Building; the PR's evidence comments for its review round; its checks for CI; the merged list; a deploy event or
 * the ask's stage for Deployed; the ask closed live or done for Checked on the site. With no reading a step stays todo.
 */
export function ticketProgress(s: TicketSources): ProgressStep[] {
  const stage = s.ask?.stage;
  const merged = !!s.merged || stage === "deploying" || stage === "shipped" || stage === "done";
  const checked = stage === "shipped" || stage === "done";
  const deployed = checked || !!s.deployed;
  const pr = !!s.pr || merged;
  const body = bodyTicket(s);
  const planned = !!s.ask || !!s.planCard || !!s.ticket?.plan || !!body?.plan;
  const rounds = body?.rounds ?? 0;
  const checks = s.pr?.checks;
  const later = (done: boolean, now: boolean): StepState => (done ? "done" : now ? "now" : "todo");
  const reviewing = !!s.pr || stage === "review";
  // Each round its own step, the last six at most: the rounds before the newest are done.
  const first = Math.max(1, rounds - 5);
  const review: ProgressStep[] = rounds
    ? Array.from({ length: rounds - first + 1 }, (_, i) => ({ key: "review" as const, label: `Review ${first + i}`, state: first + i < rounds ? "done" : later(merged, reviewing) }))
    : [{ key: "review", label: "Review", state: later(merged, reviewing) }];
  return [
    { key: "planned", label: "Planned", state: later(planned || pr, false) },
    { key: "building", label: pr ? "Built" : "Building", state: later(pr, !!s.worker.working || stage === "building") },
    ...review,
    { key: "ci", label: "CI", state: later(merged || checks === "pass", checks === "pending" || checks === "fail") },
    { key: "merged", label: "Merged", state: later(merged, stage === "merging") },
    { key: "deployed", label: "Deployed", state: later(deployed, merged) },
    { key: "checked", label: "Checked on the site", state: later(checked, deployed) },
  ];
}

export type TicketField = "title" | "description" | "solution" | "progress" | "pictures" | "outcome";

/**
 * The fields a row's ticket shows empty, after the fallbacks the sheet uses. A title from `--doing` or the chat's name
 * is a gap; Pictures are one only when the work is visual (its PR's diff touches web or client code or CSS) and neither
 * its cards nor its PR body have one; Outcome only once it is finished; Progress when no step has a reading.
 */
export function ticketGaps(s: TicketSources): TicketField[] {
  const gaps: TicketField[] = [];
  const from = ticketTitle(s).from;
  if (from === "doing" || from === "chat") gaps.push("title");
  if (!ticketProblem(s)) gaps.push("description");
  if (!s.planCard && !ticketPlan(s)) gaps.push("solution");
  if (ticketProgress(s).every((step) => step.state === "todo")) gaps.push("progress");
  const body = bodyTicket(s);
  if (body?.visual && !s.pictures && !body.images?.length) gaps.push("pictures");
  if (ticketFinished(s) && !ticketOutcome(s)) gaps.push("outcome");
  return gaps;
}

/** The ticket set for a row: its chat's in its repo, else one naming one of its PRs, each in the PR's own repo (owner/name). */
export function ticketOf(tickets: readonly TicketRecord[], w: { repo: string; chat: string; prs?: readonly { number: number; repo: string }[] }): TicketRecord | undefined {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return tickets.find((one) => same(one.repo, w.repo) && one.chat === w.chat) ?? tickets.find((one) => (w.prs ?? []).some((pr) => pr.number === one.pr && same(pr.repo, one.repo)));
}

type TicketCardOf = Pick<Need, "id" | "askId" | "chat" | "repo" | "since" | "media">;
type TicketAsk = Pick<Ask, "id" | "cardId" | "createdAt">;

const cardTime = (at: string | null | undefined) => (at && Number.isFinite(Date.parse(at)) ? Date.parse(at) : Number.POSITIVE_INFINITY);

/**
 * The cards for an ask, or for a chat with no ask, open and answered, one each (the answered one, which has his answer),
 * oldest first: the chat sheet's and the audit's. A card names its ask (`askId`, or the ask's own `cardId`); one that
 * names none counts when it came from the same chat and, with an ask, after the ask was made. A card's `repo` is its
 * PR's, set only with a PR, so one with a repo counts only when it is one of the chat's (`repos`: the ask's, the chat's
 * project and its worktree's, as askPrRepo reads them). A card naming another ask never counts: a chat takes ask after
 * ask, and theirs stay with them. With no ask, a card counts from when the chat started (`startedAt`, epoch ms), when
 * that is known: a name used again by a later chat never takes on the earlier one's cards.
 */
export function ticketCards<C extends TicketCardOf>(
  ask: TicketAsk | undefined,
  chat: string,
  repos: readonly (string | undefined)[],
  open: readonly C[],
  answered: readonly { card: C; reply: Reply }[],
  startedAt?: number,
): { card: C; reply?: Reply }[] {
  const after = ask ? cardTime(ask.createdAt) : (startedAt ?? Number.NEGATIVE_INFINITY);
  const ours = (card: C) => {
    if (ask && (card.askId === ask.id || card.id === ask.cardId)) return true;
    if (card.askId !== undefined || chat === "" || card.chat !== chat || (card.repo !== undefined && !repos.includes(card.repo))) return false;
    return after === Number.NEGATIVE_INFINITY || (card.since !== undefined && cardTime(card.since) >= after);
  };
  const byId = new Map<string, { card: C; reply?: Reply }>();
  for (const one of answered) if (ours(one.card)) byId.set(one.card.id, { card: one.card, reply: one.reply });
  for (const card of open) if (ours(card) && !byId.has(card.id)) byId.set(card.id, { card });
  return [...byId.values()].sort((a, b) => cardTime(a.card.since ?? a.reply?.at) - cardTime(b.card.since ?? b.reply?.at));
}

/** Several asks' cards as one list, one each (the first list's copy), oldest first. */
export function mergedCards<T extends { card: Pick<Need, "id" | "since">; reply?: Pick<Reply, "at"> }>(lists: readonly (readonly T[])[]): T[] {
  const byId = new Map<string, T>();
  for (const one of lists.flat()) if (!byId.has(one.card.id)) byId.set(one.card.id, one);
  return [...byId.values()].sort((a, b) => cardTime(a.card.since ?? a.reply?.at) - cardTime(b.card.since ?? b.reply?.at));
}

/**
 * The cards a row's sheet holds from the asks it links and the one it shows, read the same by the sheet and the audit. A
 * chat's own asks hold its cards; with none, its own cards stay, with those it sent naming an ask it is linked to. A map
 * row's linked asks hold only the cards that name them, even when the row borrows its ask's chat name. `cardsOf(one, tied)`
 * reads an ask's cards, or the row's with none; tied, only the cards that name the ask, never its chat's other cards.
 */
export function heldCards<T extends { card: Pick<Need, "id" | "since" | "chat">; reply?: Pick<Reply, "at"> }>(
  w: Pick<Worker, "id" | "chat" | "repo" | "project" | "branch">,
  ask: Ask | undefined,
  linked: readonly Ask[],
  cardsOf: (one: Ask | undefined, tied: boolean) => T[],
): T[] {
  const mapRow = w.id.includes(":");
  const own = new Set(asksOfChat(w, linked).map((one) => one.id));
  const holders = own.size ? linked.filter((one) => own.has(one.id)) : mapRow ? linked : [];
  return mergedCards(
    holders.length
      ? holders.map((one) => cardsOf(one.id === ask?.id ? ask : one, mapRow || !own.has(one.id)))
      : [cardsOf(undefined, false), ...linked.map((one) => cardsOf(one, true).filter((entry) => entry.card.chat === w.chat))],
  );
}

const isImage = (ref: MediaRef | undefined): ref is MediaRef => !!ref && ref.type.startsWith("image/");

/** A card's pictures: its stills, and its before, after and poster when they are images. */
export function cardImages(card: Pick<Need, "media">): MediaRef[] {
  const media = card.media;
  if (!media) return [];
  const all = [...(media.stills ?? []), media.before, media.after, media.poster].filter(isImage);
  return all.filter((ref, i) => all.findIndex((one) => one.sha256 === ref.sha256) === i);
}
