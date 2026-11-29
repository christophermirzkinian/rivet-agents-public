import { askPrRepo, asksOfChat, newestAskOf, sameRepo, workerOfAsk, type MergedReading, type StageReadings } from "./ask-stages.js";
import { isFinished, type Ask } from "./asks.js";
import type { TimelineEvent } from "./ops.js";
import { MERGE_MOVING_MS } from "./summary.js";
import type { Worker } from "./workers.js";

// Which asks and PRs a map row is about, read the same way by the map, the chat sheet and the server's ticket audit.

const ASK_ID = /(?<![A-Za-z0-9])a-(\d{1,5})(?![A-Za-z0-9])/g;
const BRANCH_ASK = /^a(\d{1,5})-/;

/**
 * The ask ids a title or branch names: `(a-12)` or `a-12` in either, and a branch that starts `a12-`. A bare `a12` in a
 * title is a word, not an ask.
 */
export function askIdsIn(title: string | undefined, branch?: string): string[] {
  const named = [title, branch].flatMap((text) => [...(text ?? "").matchAll(ASK_ID)].map((match) => match[1]!));
  const lead = BRANCH_ASK.exec(branch ?? "")?.[1];
  return [...new Set([...named, ...(lead ? [lead] : [])])].map((n) => `a-${n}`);
}

/** A map row's `what` for its PR: its number and title, without the ` (#N)` a merge's title ends with. */
export const prWhat = (number: number, title: string): string => `#${number} ${title.replace(/\s*\(#\d+\)\s*$/, "")}`;

/** Whether a merge at `at` is from before `since` (the ask's making): an earlier job's, which the ask names only for context. */
export function mergedBefore(at: string | null, since: string | undefined): boolean {
  return since !== undefined && (at === null || Date.parse(at) < Date.parse(since));
}

type Chat = Pick<Worker, "chat" | "repo" | "project">;

/**
 * The row's PRs an ask names, in the ask's repo as its chat's worktree reads it, bar one merged before the ask was made:
 * that one it names only for context (desks.ts claims).
 */
export function linkedPrs(ask: Ask, w: Pick<Worker, "repo" | "prs">, chats: readonly Chat[], merged: StageReadings["merged"]): { number: number; repo: string }[] {
  const repo = askPrRepo(ask, workerOfAsk(ask, chats));
  if (!sameRepo(repo, w.repo)) return [];
  const before = (pr: number) => merged.some((one) => one.number === pr && sameRepo(one.repo, repo) && mergedBefore(one.at, ask.createdAt));
  return ask.prs.filter((pr) => (w.prs ?? []).includes(pr) && !before(pr)).map((number) => ({ number, repo }));
}

/**
 * Every open ask a row is about, newest first: its chat's own and one naming a PR of the row's (linkedPrs). A row the
 * map builds from GitHub or the push queue has no chat to hold an ask, so with neither its title or branch may name one;
 * a chat's doing text can mention an ask it only follows, so a chat's row never links by it, only by an ask its name or
 * branch numbers (asksOfChat).
 */
export function linkedAsks(w: Pick<Worker, "id" | "chat" | "repo" | "project" | "prs" | "what" | "branch">, asks: readonly Ask[], chats: readonly Chat[] = [], merged: StageReadings["merged"] = []): Ask[] {
  const own = new Set(asksOfChat(w, asks).map((ask) => ask.id));
  const open = asks.filter((ask) => !isFinished(ask.stage));
  // A map row may carry the chat name of the ask it was built from; that chat's other asks naming only other PRs are not its.
  const mapRow = w.id.includes(":");
  const direct = open.filter((ask) => {
    const viaPr = linkedPrs(ask, w, chats, merged).length > 0;
    return viaPr || (own.has(ask.id) && !(mapRow && ask.prs.length));
  });
  const named = !direct.length && w.id.includes(":") ? askIdsIn(w.what, w.branch) : [];
  const inRepo = (ask: Ask) => sameRepo(askPrRepo(ask, workerOfAsk(ask, chats)), w.repo);
  return (direct.length ? direct : open.filter((ask) => named.includes(ask.id) && inRepo(ask))).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/**
 * The ask a row's sheet shows: a chat's row its newest own; a map row (built from GitHub or the push queue) that one only
 * when the links hold it, else its newest link.
 */
export function shownAsk(w: Pick<Worker, "id" | "chat" | "repo" | "project" | "prs" | "what" | "branch">, asks: readonly Ask[], chats: readonly Chat[], merged: StageReadings["merged"]): Ask | undefined {
  const ask = newestAskOf(w, asks);
  if (!w.id.includes(":")) return ask;
  const linked = linkedAsks(w, asks, chats, merged);
  return ask && linked.some((one) => one.id === ask.id) ? ask : linked[0];
}

/** Whether a deploy or shipped event names the merge, by its number or its merge commit. */
export const wentOut = (event: TimelineEvent, out: readonly TimelineEvent[]) =>
  out.some((one) => (one.number === event.number && sameRepo(one.repo, event.repo)) || (one.sha && event.mergeSha?.startsWith(one.sha)) || one.patchMerges?.some((sha) => event.mergeSha?.startsWith(sha) || (event.mergeSha && sha.startsWith(event.mergeSha))));

/** The merges the map's rows go by: a merged PR counts for half an hour, until a deploy or a shipped event says it went out. */
export function movingMerges(events: readonly TimelineEvent[], now: number): MergedReading[] {
  const out = events.filter((event) => event.kind === "deploy" || event.kind === "shipped");
  return events.flatMap((event) => {
    if (event.kind !== "merged" || event.number === undefined || !event.at || !(now - Date.parse(event.at) < MERGE_MOVING_MS)) return [];
    if (wentOut(event, out)) return [];
    return [{ repo: event.repo, number: event.number, ...(event.branch ? { branch: event.branch } : {}), at: event.at }];
  });
}
