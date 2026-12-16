import { randomUUID } from "node:crypto";

import { chatImages, type ChatMessage, type PostedCard } from "../../shared/command.js";
import {
  answerText,
  CONVERSATIONS_PAGE_MAX,
  conversationBatchSchema,
  conversationDoneSchema,
  conversationMergeSchema,
  conversationPatchSchema,
  conversationSplitSchema,
  chatBadge,
  ownsNoCard,
  TEAM_ROOM_ID,
  UPDATES_ID,
  type BatchResponse,
  type ConversationDetail,
  type ConversationEvent,
  type ConversationPatch,
  type ConversationPage,
  type ConversationsResponse,
  type ConversationStage,
  type ConversationSummary,
  type MergeResponse,
  type SplitResponse,
} from "../../shared/conversations.js";
import { bareGotIt, DECISION, isGotIt, UPDATE } from "../../shared/answers.js";
import { DONE_CARD, doneCardParts } from "../../shared/asks.js";
import { ID_PATTERN, type Need, type Reply } from "../../shared/board.js";
import { NO_REPO } from "../../shared/board.js";
import { SILENT_FILINGS, type CommandStore } from "../commandstore.js";
import { rivetPayload } from "../push.js";
import { cardKey, conversationSummary, idle, isClosed, linkedPrs, listOrder, MIXED_CHATS, prStageKey, uniquePrs, waitsOnYou } from "../conversations.js";
import { decodeSegment, hasBearer, HttpError, json, readJson, requireSameOrigin } from "../httputil.js";
import { APP_ONLY_PROJECTS, MAX_THREAD_TITLE, THREAD_MESSAGES_MAX, type ThreadPatch, type ThreadProject } from "../../shared/threads.js";
import { type CardItem } from "../threads.js";
import type { Router } from "./router.js";
import type { ThreadsApi } from "./threads.js";

// Conversations (src/shared/conversations.ts): the list your Chat tab shows, one conversation, and your
// rename, Close, read marker, marked unread and pin, one at a time or ticked in Select mode. Read with his session or
// the board token; changed with his session, except Rivet's done (the board token, `rivet conversation done`). A
// conversation idle over two hours is under Archived as the list is read (nothing written). A change goes out on the
// chat stream as a `conversation` event. Card answers land here as his messages.

const PREFIX = "/api/conversations/";
const PATCH_BODY_MAX = 4 * 1024;
const CARD_PREFIX = "/api/card-conversations/";
/** How much of a card's ask its inline bubble keeps. */
const POSTED_ASK_MAX = 200;
const BATCH_BODY_MAX = 16 * 1024;

/** How often the bridge's PR stages are recorded: well inside the 14 days a merge or close stays in its readings. */
const STAGE_RECORD_MS = 60 * 60_000;
/** A listener's failed write (a card answer's line, title or filing; a card note) is tried again this often, this many times: about five minutes. */
export const WRITE_RETRY_MS = 30_000;
export const WRITE_RETRIES = 10;
/** A write held for the next start: its kind names the replay, its payload (ids, never closures) what it replays. */
type Durable = { kind: string; payload: unknown };
/** A write as one listener first tries it and a start replays it. */
type HeldWrite = { what: string; run: () => void };

export function registerConversations(
  router: Router,
  commands: CommandStore,
  threads: ThreadsApi,
  out: { broadcast: (message: ChatMessage) => void; announce: (event: ConversationEvent) => void },
): void {
  const { config, store, requireSession, now, logger, push } = router.deps;

  /** Every conversation as a row, with the order it arrived in, the open ones and the rest. Reads never write. */
  function rows(opened?: string, taken?: ReturnType<ThreadsApi["summaries"]>): { open: { summary: ConversationSummary; seq: number }[]; older: { summary: ConversationSummary; seq: number }[] } {
    const at = now().toISOString();
    const cutover = commands.cutover(at);
    commands.ensureUpdates(at);
    // Agent Chat is always listed, so it is there before any agent writes in it. Best effort: a failed seed never fails
    // the read, or a change already made that answers with the list.
    try {
      commands.ensureTeamRoom(at);
    } catch (error) {
      logger.error(`[conversations] Agent Chat not seeded: ${error instanceof Error ? error.message : String(error)}`);
    }
    const read = taken ?? threads.summaries(opened);
    const { rows: threadRows, threads: summaries, links, waiting } = read;
    const unread = commands.unreadCounts(cutover);
    const linked = linksOf(read);
    const recorded = remember(linked);
    const stageOf = stages([...linked.values(), ...recorded.values()].flat(), at);
    const filed = commands.filedCards();
    const open: { summary: ConversationSummary; seq: number }[] = [];
    const older: { summary: ConversationSummary; seq: number }[] = [];
    for (const [index, row] of threadRows.entries()) {
      const prs = [...(linked.get(row.id) ?? []), ...(recorded.get(row.id) ?? [])];
      const summary = conversationSummary(summaries[index]!, row, links.get(row.id), unread.get(row.id) ?? 0, stageOf, prs, filed.has(row.id));
      // A conversation is listed once it has a message since the cutover, or while pinned, marked unread, reopened or
      // waiting on you, until you close it or it sits idle two hours (Archived; never while it waits on you). Updates
      // never: news is update cards, and the old conversation stays read-only under Archived.
      // Agent Chat always.
      const waits = waitsOnYou(summary, row, waiting.has(row.id));
      const listed =
        row.id === TEAM_ROOM_ID ||
        (!summary.updates &&
          (row.lastAt >= cutover || row.pinnedAt !== null || row.unreadAt !== null || (row.closedAt === null && row.sweptAt !== null) || waits) &&
          !isClosed(row) &&
          !idle({ needsYou: waits }, row, Date.parse(at)));
      // Older rows also offer Reopen when they predate the list and were never explicitly closed. Updates stays
      // read-only with its existing summary; Agent Chat is always listed. This does not write a close timestamp.
      if (!listed && !summary.updates) summary.closed = true;
      (listed ? open : older).push({ summary, seq: row.lastSeq });
    }
    return { open, older };
  }

  /**
   * The PRs each conversation (not Updates) links now. A bare `#n` is the PR with that number it linked before, else
   * the one the bridge's readings show.
   */
  function linksOf({ rows: threadRows, threads: summaries, links }: ReturnType<ThreadsApi["summaries"]>): Map<string, string[]> {
    const live = bareResolver(threads.prStages());
    const before = commands.conversationPrs();
    return new Map(
      threadRows.flatMap((row, index) => {
        if (ownsNoCard(row.id)) return [];
        const resolve = (number: number) => before.get(row.id)?.find((key) => key.endsWith(`#${number}`)) ?? live(number);
        return [[row.id, linkedPrs(summaries[index]!, links.get(row.id), resolve)] as const];
      }),
    );
  }

  /** A bare `#n`'s PR from the bridge's readings: the main repo's when it has one, else another repo's. */
  function bareResolver(live: ReadonlyMap<string, ConversationStage>): (number: number) => string | undefined {
    const byNumber = new Map<number, string[]>();
    for (const key of live.keys()) {
      const number = Number(key.slice(key.lastIndexOf("#") + 1));
      byNumber.set(number, [...(byNumber.get(number) ?? []), key]);
    }
    return (number) => {
      const keys = byNumber.get(number) ?? [];
      return keys.find((key) => key === prStageKey({ repo: null, number })) ?? keys[0];
    };
  }

  // Records what each conversation links and every stage the bridge's readings show each hour, so a PR that merges or
  // closes and leaves its 14 days while nobody opens Chat keeps both its link and its last stage.
  const recordStages = () => {
    try {
      commands.rememberConversationPrs(linksOf(threads.summaries()));
      commands.rememberPrStages(threads.prStages(), now().toISOString());
    } catch (error) {
      logger.error(`[conversations] PR stages not recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const stageTimer = setInterval(recordStages, STAGE_RECORD_MS);
  stageTimer.unref();
  router.onClose(() => clearInterval(stageTimer));

  /** Records what each conversation links now and returns everything it ever linked; only the read is lost on an error. */
  function remember(linked: ReadonlyMap<string, readonly string[]>): Map<string, string[]> {
    try {
      commands.rememberConversationPrs(linked);
    } catch (error) {
      logger.error(`[conversations] PR links not recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
    return commands.conversationPrs();
  }

  /**
   * Each PR's stage: GitHub's now, else the last one recorded. Every stage the bridge's readings show is recorded on
   * each list read, so a PR that leaves its 14 days keeps the colour it had. No GitHub call: the bridge's readings only.
   */
  function stages(prs: readonly string[], at: string): (key: string) => ConversationStage | undefined {
    const live = threads.prStages();
    try {
      commands.rememberPrStages(live, at);
    } catch (error) {
      logger.error(`[conversations] PR stages not recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
    const stored = commands.prStages([...new Set(prs.map((key) => key.toLowerCase()))].filter((key) => !live.has(key)));
    return (key) => live.get(key) ?? (stored.get(key) as ConversationStage | undefined);
  }

  // The open list (pinned ones, then newest first), or with `older=1` "Archived", newest
  // first, `limit` at a time from `before` (the `next` of the page before).
  router.on("GET", "/api/conversations", ({ request, response, url }) => {
    const rivet = hasBearer(request, config.boardTokenDigest);
    if (!rivet) requireSession(request);
    const params = url.searchParams;
    const olderPage = params.get("older") === "1";
    const limit = params.has("limit") ? Number(params.get("limit")) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > CONVERSATIONS_PAGE_MAX) throw new HttpError(400, `limit is 1 to ${CONVERSATIONS_PAGE_MAX}`);
    const before = params.get("before");
    if (before !== null && !/^\d{1,15}$/.test(before)) throw new HttpError(400, "invalid cursor");
    const { open, older } = rows();
    const unread = chatBadge(open.map((row) => row.summary));
    if (!olderPage) {
      // The board token is the chats', and chats never read Agent Chat.
      const listed = rivet ? open.filter((row) => row.summary.id !== TEAM_ROOM_ID) : open;
      json(response, 200, { conversations: listOrder(listed), older: older.length, unread } satisfies ConversationsResponse);
      return;
    }
    const list = older.filter((row) => (before === null || row.seq < Number(before)) && !(rivet && row.summary.id === TEAM_ROOM_ID)).sort((a, b) => b.seq - a.seq);
    const page = list.slice(0, limit);
    const body: ConversationsResponse = {
      conversations: page.map((row) => row.summary),
      older: older.length,
      unread,
      ...(list.length > limit ? { next: String(page.at(-1)!.seq) } : {}),
    };
    json(response, 200, body);
  });

  function detail(id: string): ConversationDetail {
    // One status read for the thread and its row in the list, not one each.
    const read = threads.summaries(id);
    const thread = threads.detail(id, read);
    const { open, older } = rows(id, read);
    const conversation = [...open, ...older].find((row) => row.summary.id === id)!.summary;
    return { ...thread, conversation };
  }

  // With `before` (a message of it), the page of messages older than that one.
  router.onPrefix("GET", PREFIX, ({ request, response, url }) => {
    const rivet = hasBearer(request, config.boardTokenDigest);
    if (!rivet) requireSession(request);
    const id = threads.threadFrom(url.pathname.slice(PREFIX.length));
    if (rivet && id === TEAM_ROOM_ID) throw new HttpError(404, "no such conversation");
    const before = url.searchParams.get("before");
    if (before === null) {
      json(response, 200, detail(id));
      return;
    }
    if (!ID_PATTERN.test(before)) throw new HttpError(400, "invalid cursor");
    const page = commands.threadMessagesBefore(id, before, THREAD_MESSAGES_MAX);
    if (!page) throw new HttpError(400, "before is not a message of this conversation");
    json(response, 200, page satisfies ConversationPage);
  });

  // Select mode: one action on every conversation ticked (any message's id names its conversation; an unknown one is
  // skipped). Updates and Agent Chat are never closed.
  router.on("POST", "/api/conversations/batch", async ({ request, response }) => {
    requireSameOrigin(request, config.origin);
    requireSession(request);
    const parsed = conversationBatchSchema.safeParse(await readJson(request, BATCH_BODY_MAX));
    if (!parsed.success) {
      json(response, 400, { error: "invalid conversation batch", issues: parsed.error.issues.slice(0, 20) });
      return;
    }
    const { ids, action } = parsed.data;
    const change: ConversationPatch = action === "read" ? { read: true } : action === "unread" ? { unread: true } : { closed: action === "close" };
    const at = now().toISOString();
    let changed = 0;
    for (const id of new Set(ids.map((one) => commands.threadOf(one)))) {
      if (id === null || ((id === UPDATES_ID || id === TEAM_ROOM_ID) && action === "close")) continue;
      if (!commands.patchConversation(id, change, at)) continue;
      changed += 1;
      out.announce({ id });
    }
    json(response, 200, { changed } satisfies BatchResponse);
  });

  router.onPrefix("PATCH", PREFIX, async ({ request, response, url }) => {
    // Rivet (the board token) marks a conversation done or not, and nothing else.
    const rivet = hasBearer(request, config.boardTokenDigest);
    if (!rivet) {
      requireSameOrigin(request, config.origin);
      requireSession(request);
    }
    const id = threads.threadFrom(url.pathname.slice(PREFIX.length));
    // A change answers with the conversation, so the board token never changes the Team room either.
    if (rivet && id === TEAM_ROOM_ID) throw new HttpError(404, "no such conversation");
    const parsed = (rivet ? conversationDoneSchema : conversationPatchSchema).safeParse(await readJson(request, PATCH_BODY_MAX));
    if (!parsed.success && rivet) throw new HttpError(403, "the board token only marks a conversation done or not");
    if (!parsed.success) {
      json(response, 400, { error: "invalid conversation change", issues: parsed.error.issues.slice(0, 20) });
      return;
    }
    if (id === UPDATES_ID && "closed" in parsed.data && parsed.data.closed) throw new HttpError(409, "Updates cannot be closed");
    if (id === UPDATES_ID && "done" in parsed.data && parsed.data.done) throw new HttpError(409, "Updates is never done");
    if (id === TEAM_ROOM_ID && "closed" in parsed.data && parsed.data.closed) throw new HttpError(409, "Agent Chat cannot be closed");
    let changed: boolean;
    try {
      changed = commands.patchConversation(id, parsed.data, now().toISOString());
    } catch (error) {
      if (error instanceof RangeError) throw new HttpError(400, error.message);
      throw error;
    }
    if (changed) out.announce({ id });
    json(response, 200, detail(id));
  });

  /**
   * A card answer becomes your message, with the reply's id, in the card's conversation: the one cardOwner picks
   * (as the card's Round line does; the card still counts as live for it), else the one an earlier answer to the card
   * is in, else a new one titled after the card and filed under its repo's project. A private repo's card (an
   * app-only project) joins only an app-only conversation, so nothing private lands where Share is offered. Rivet's
   * follow-up `--reply-to <reply id>` then lands beside it. It never pushes: you just wrote it. A retried answer
   * adds no second message, and files the card, or a conversation it started, only if that step was lost (never over
   * later edits).
   */
  function answered(reply: Reply): void {
    const existing = commands.getChatMessage(reply.id);
    const card: CardItem & { id: string } = {
      id: reply.itemId,
      // A card that names its ask belongs to that ask's conversation, though the ask keeps another card.
      ...(reply.item.askId ? { askId: reply.item.askId } : {}),
      ...(reply.item.repo ? { repo: reply.item.repo } : {}),
      ...(reply.item.pr !== undefined ? { pr: reply.item.pr } : {}),
      // Rivet's chat is no sign of an ask's ownership.
      ...(reply.item.chat && !MIXED_CHATS.has(reply.item.chat.toLowerCase()) ? { chat: reply.item.chat } : {}),
    };
    let thread: string;
    if (existing) {
      thread = existing.threadId ?? existing.id;
      // A line left in its own conversation without its title (an older build's, or one whose title threw after it) gets
      // it now, only while still unfiled (never over later edits).
      if (thread === reply.id && !commands.threadFiled(reply.id)) commands.patchThread(reply.id, answerTitle(reply.itemTitle), reply.at);
    } else {
      const { owner } = threads.ownership(card);
      const fits = (id: string | null | undefined) => (id && !ownsNoCard(id) ? id : null);
      // The conversation the card was filed in wins; then as before. An answer from before conversations
      // (retried now) keeps the conversation Rivet's replies to it are in; a card filed nowhere joins one its stem,
      // PR or chat matches before it starts its own.
      // A card whose replyTo names nothing was filed nowhere on purpose: its answer goes where its Round line says (the
      // owner, at any strength, as for every card), never by a stem, PR or chat guess from other cards' filings.
      // One naming a stored answer with no line of its own goes where placeCard puts it, else is guessed no more.
      const replyTo = store.getBoard()?.board.needs.find((one) => one.id === reply.itemId)?.replyTo;
      const answer = linelessAnswer(replyTo);
      const slip = answer !== null || namesNothing(replyTo);
      thread =
        fits(commands.cardConversation(reply.itemId)?.thread) ??
        (answer ? answerPlace(answer, fits) : null) ??
        fits(owner(card)?.thread) ??
        fits(commands.cardThread(reply.itemId)) ??
        fits(commands.repliedIn(reply.id)) ??
        (slip ? null : fits(commands.filedLike(matchOf(card))?.thread)) ??
        reply.id;
      // Where the line lands (as addChatMessage places it): a filing whose own line was never written names no
      // conversation, so the answer starts its own.
      if (thread !== reply.id) thread = commands.threadOf(thread) ?? reply.id;
      // The line, alone: once written it stands whatever fails after it, and the retry or the next start titles a
      // conversation it started and files the card.
      commands.addChatMessage({ id: reply.id, from: "owner", text: answerText(reply), at: reply.at, images: chatImages(reply), files: reply.files, card: reply.itemId, cardTitle: reply.itemTitle, thread });
      if (thread === reply.id) commands.patchThread(reply.id, answerTitle(reply.itemTitle), reply.at);
    }
    // The card is filed once only (fileCard), so a retry files it only when an earlier try threw first.
    if (!ownsNoCard(thread)) commands.fileCard({ card: reply.itemId, thread, via: "answer", ...keyOf(card), at: reply.at });
    // Again on a retry: a first try that threw after the line never sent it, and the app takes a line it has by its id.
    out.broadcast(commands.getChatMessage(reply.id)!);
  }

  /** The title of a conversation a card answer starts: the card's title. */
  function answerTitle(title: string): ThreadPatch {
    return { title: title.slice(0, MAX_THREAD_TITLE) };
  }

  /** What a card is matched on when its writer names no conversation: its id's stem and PR, its PR, its chat. */
  function keyOf(card: CardItem & { id: string }): { stem: string | null; repo: string | null; pr: number | null; chat: string | null } {
    const key = cardKey(card.id);
    return { stem: key.stem, repo: card.repo ?? NO_REPO, pr: card.pr ?? key.pr, chat: card.chat && !MIXED_CHATS.has(card.chat.toLowerCase()) ? card.chat : null };
  }

  /**
   * A replyTo naming nothing the app knows (no message, no filed card, no card on the board): a slip, such as a short
   * id, so no stem, PR or chat guess stands in for the conversation its writer meant.
   */
  function namesNothing(replyTo: unknown): boolean {
    if (typeof replyTo !== "string" || commands.threadOf(replyTo) || commands.cardConversation(replyTo) || store.getReply(replyTo)) return false;
    return !(store.getBoard()?.board.needs ?? []).some((one) => one.id === replyTo);
  }

  /**
   * A replyTo naming a stored answer with no chat line of its own (one from before conversations, a Seen reply, or one
   * whose line never landed): that answer, else null.
   */
  function linelessAnswer(replyTo: unknown): Reply | null {
    return typeof replyTo === "string" && !commands.threadOf(replyTo) ? store.getReply(replyTo) : null;
  }

  /**
   * Where a lineless answer is: its card's conversation (the one answered() tries first, and a merge's card
   * line, cardLine, joins), then the one the latest reply to it is in. Its card's owner and chat, which answered() tries
   * next, are not read: they are a guess for a card that only names the answer. A filing whose conversation has no line
   * left names none. Null: none fits, and nothing is guessed.
   */
  function answerPlace(answer: Reply, fits: (id: string | null | undefined) => string | null): string | null {
    const filed = commands.cardConversation(answer.itemId)?.thread;
    return fits(filed ? commands.threadOf(filed) : null) ?? fits(commands.repliedIn(answer.id));
  }

  /** A Done card (`ask-<id>-done`) with its ask's id and latest PR to place it by, else null. */
  function doneNeed(need: Need): Need | null {
    if (!DONE_CARD.test(need.id)) return null;
    const ask = store.getAsk(need.id.slice("ask-".length, -"-done".length));
    if (!ask) return need;
    const pr = ask.prs.at(-1);
    return { ...need, askId: ask.id, ...(pr !== undefined ? { pr } : {}) };
  }

  function matchOf(card: CardItem & { id: string }): { stem: string | null; repo: string; pr: number | null; chat: string | null } {
    const key = keyOf(card);
    return { ...key, repo: key.repo ?? NO_REPO };
  }

  /**
   * The conversation a new card belongs in: the message, card or stored answer its writer names (`replyTo`; one naming
   * none is placed only by its ask; one naming a stored answer with no line goes to its ask's conversation first, and in
   * none that fits is guessed no more), else the conversation whose ask names it, else
   * the newest card filed with the same stem, PR or chat, else one whose ask or steps link its PR or chat. Null: none fits,
   * and its answer starts one (the writer is told, so it never happens silently). A private repo's card joins only an
   * app-only conversation, as its answer would.
   */
  function placeCard(need: Pick<Need, "id" | "askId" | "repo" | "pr" | "chat" | "replyTo">): { thread: string; via: string } | null {
    // Rivet's chat is no sign of an ask's ownership either.
    const chat = need.chat && !MIXED_CHATS.has(need.chat.toLowerCase()) ? need.chat : undefined;
    const card: CardItem & { id: string } = { id: need.id, ...(need.askId ? { askId: need.askId } : {}), ...(need.repo ? { repo: need.repo } : {}), ...(need.pr !== undefined ? { pr: need.pr } : {}), ...(chat ? { chat } : {}) };
    // Placing takes an owner only at strength 3 and up (an ask's, its card's or Rivet's steps' link), which no thread's
    // messages give, so they are not read: a board write places each new card against the threads as the cards before
    // it left them, so this runs once per card.
    const { owner } = threads.ownership(card, { said: false });
    const fits = (id: string | null | undefined) => (id && !ownsNoCard(id) ? id : null);
    const replyTo = typeof need.replyTo === "string" ? need.replyTo : null;
    let unknownReply = false;
    let answer: Reply | null = null;
    let owned: ReturnType<typeof owner> | undefined;
    if (replyTo) {
      const named = fits(commands.threadOf(replyTo)) ?? fits(commands.cardConversation(replyTo)?.thread);
      if (named) return { thread: named, via: "reply-to" };
      answer = linelessAnswer(replyTo);
      if (answer) {
        // A stored reply with no line of its own only names the card it answered: the card's ask (one naming it, or that
        // it names) outranks it, as the ask's work is in the ask's conversation. Else it is in its card's conversation,
        // then the one the latest reply to it is in (answerPlace).
        owned = owner(card);
        const asked = owned && owned.strength === 5 ? fits(owned.thread) : null;
        const there = asked ?? answerPlace(answer, fits);
        if (there) return { thread: there, via: asked ? "ask" : "reply-to" };
      }
      unknownReply = namesNothing(replyTo);
      if (unknownReply) logger.error(`[conversations] card ${need.id} names ${replyTo}, which is no message or card: placed by its ask only`);
    }
    if (owned === undefined) owned = owner(card);
    if (owned && owned.strength === 5 && fits(owned.thread)) return { thread: owned.thread, via: "ask" };
    // A replyTo naming nothing is a slip (a short id): a stem, PR or chat guess would put the card in a conversation
    // its writer never named, so it is filed nowhere and the CLI asks for the full id. An answer before then follows
    // the card's Round line (its owner, answered()), else starts a conversation of its own. A stored answer in no
    // conversation that fits is named, not slipped, and is guessed no more than a slip.
    if (unknownReply || answer) return null;
    const like = commands.filedLike(matchOf(card));
    if (like && fits(like.thread)) return like;
    // Its ask's or Rivet's steps' PR or chat; a PR or chat a conversation only mentions is too weak a sign to post into it.
    if (owned && owned.strength >= 3 && fits(owned.thread)) return { thread: owned.thread, via: owned.strength === 4 ? "pr" : "chat" };
    return null;
  }

  /**
   * The line of its conversation a card's replyTo names, which it answers, so Chat shows it beside a line you typed
   *. An update card is news, never an answer: the board refuses one answering his message, so only a say
   * progress card, filed by naming its conversation, carries one.
   */
  function answersLine(need: Need, place: { thread: string }): string | undefined {
    const replyTo = need.replyTo;
    if (typeof replyTo !== "string" || need.kind === UPDATE || isGotIt(need)) return undefined;
    return commands.threadOf(replyTo) === place.thread ? replyTo : undefined;
  }

  /** An inChat card keeps its whole ask on its line: its bubble is where it is read, answered or not. */
  const inChatPosted = (need: Need): PostedCard => ({ id: need.id, kind: need.kind, title: need.title, ...(need.ask ? { ask: need.ask } : {}), label: need.inChat!.label });

  /** A card posted before it kept its replyTo gets it now; an inChat card that changed has its new words on its line. */
  function relink(need: Need): void {
    const filed = commands.cardConversation(need.id);
    const answers = filed?.posted ? answersLine(need, filed) : undefined;
    if (filed?.posted && answers) commands.linkPostedReply(filed.posted, answers);
    if (filed?.posted && need.inChat && commands.setPostedCard(filed.posted, inChatPosted(need))) out.broadcast(commands.getChatMessage(filed.posted)!);
  }

  /**
   * Files a card and puts it in its conversation as Rivet's message, once. `fresh`: the card is new to the board, so
   * one filed before (dropped, then added again) is placed again, and posted anew where it now belongs.
   */
  function fileCard(need: Need, at: string, fresh: boolean): void {
    const filing = commands.cardConversation(need.id);
    // A filing whose line was never recorded (its write threw) is not `before`: it is finished below.
    const before = filing && (filing.posted !== null || SILENT_FILINGS.includes(filing.via)) ? filing : null;
    if (before && !fresh) return relink(need);
    const id = randomUUID();
    // An unrecorded filing is finished, never filed again: its line, once written, is recorded wherever it now is, and one
    // never written is posted where it was filed, as line `id`. A card dropped and added again before any line was written
    // is placed as new.
    if (filing && !before) {
      const written = commands.postedLine(need.id);
      if (written || !fresh) return finishPost(need, filing, at, written, id);
    }
    // A Done card is placed as its ask's close is: by its ask and the ask's latest PR, which it does not carry. Its replyTo
    // is the ask's replyId, copied by the server rather than named by a writer: one naming nothing, or a stored answer in
    // no conversation that fits, falls back to the ask's PR and chat matching.
    const done = doneNeed(need);
    const place = placeCard(done ?? need) ?? (done && (linelessAnswer(done.replyTo) || namesNothing(done.replyTo)) ? placeCard({ ...done, replyTo: undefined }) : null);
    if (!place || (before && place.thread === before.thread)) return before ? relink(need) : undefined;
    const card = { id: need.id, ...(need.repo ? { repo: need.repo } : {}), ...(need.pr !== undefined ? { pr: need.pr } : {}), ...(need.chat ? { chat: need.chat } : {}) };
    if (!commands.fileCard({ card: need.id, thread: place.thread, via: place.via, ...keyOf(card), at, ...(filing ? { again: true } : {}) })) return;
    filedThisWrite.add(need.id);
    postCard(need, place, at, id);
  }

  /**
   * Finishes a card filed in `filed` whose line was never recorded: a line already `written` is recorded in the
   * conversation it is in now, else one is posted as `id`, the one fileCard minted for this card.
   */
  function finishPost(need: Need, filed: { thread: string; via: string }, at: string, written: { id: string; thread: string } | null, id: string): void {
    if (written) {
      finishLine(need, commands.getChatMessage(written.id)!);
      return relink(need);
    }
    postCard(need, filed, at, id);
  }

  /** Puts a filed card in its conversation as Rivet's line `id`, and records it. */
  function postCard(need: Need, place: { thread: string; via: string }, at: string, id: string): void {
    // A Done card's line here is what is done (its title already names the ask); with nothing said, what was asked.
    const parts = DONE_CARD.test(need.id) && need.ask ? doneCardParts(need.ask) : null;
    const ask = parts ? parts.done.join(" · ") || parts.asked : need.ask?.split("\n").find((line) => line.trim() !== "")?.trim();
    const posted: PostedCard = need.inChat ? inChatPosted(need) : { id: need.id, kind: need.kind, title: need.title, ...(ask ? { ask: ask.slice(0, POSTED_ASK_MAX) } : {}) };
    const answers = answersLine(need, place);
    finishLine(need, commands.addChatMessage({ id, from: "rivet", text: need.title, at, thread: place.thread, posted, ...(answers ? { replyTo: answers } : {}) }));
  }

  /**
   * A card's line is sent, and only then recorded: a step that throws leaves it unrecorded, so the next board write
   * finds the line and does the rest again.
   */
  function finishLine(need: Need, message: ChatMessage): void {
    out.broadcast(message);
    commands.setCardPosted(need.id, message.id);
  }

  /**
   * Writes made after their request was answered (a card answer's 201, a card note), which nothing else would try again
   * when one fails, and the start's repairs below, which must not stop the server starting. A failed one waits
   * here, newest under its key, while the server runs: a tick tries them in order and stops at its first failure (the
   * rest would most likely wait on the same lock), which goes to the back, so the next tick starts with the one after
   * it, and one is given up after WRITE_RETRIES failed retries. A durable one (a card answer's line, a card note) is also
   * held in the command store from before its first try until it goes in, so the next start does it again after a
   * restart or a give-up; each must be safe to run twice.
   */
  const failedWrites = new Map<string, { run: () => void; what: string; tries: number; durable?: Durable; held: boolean }>();
  /** Holds a durable write for the next start; false, logged, when that throws, and the retry tries holding it again. */
  const hold = (key: string, durable: Durable): boolean => {
    try {
      commands.holdWrite(key, durable.kind, JSON.stringify(durable.payload), now().toISOString());
      return true;
    } catch (error) {
      logger.error(`[conversations] ${key} not held for a restart: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  /** A write that went in: a held one left behind only runs again at the next start, which does nothing twice. */
  const wrote = (key: string, durable: Durable | undefined): void => {
    failedWrites.delete(key);
    if (!durable) return;
    try {
      commands.dropWrite(key);
    } catch (error) {
      logger.error(`[conversations] ${key} done, still held: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const attempt = (key: string, what: string, run: () => void, durable: Durable | undefined, held: boolean): void => {
    try {
      run();
      wrote(key, durable);
    } catch (error) {
      logger.error(`[conversations] ${what}: ${error instanceof Error ? error.message : String(error)}`);
      failedWrites.delete(key);
      failedWrites.set(key, { run, what, tries: 0, durable, held });
    }
  };
  /** Runs `run`; on a throw, logs `what` and keeps `run` under `key` for the retry, in place of any held there. */
  const write = (key: string, what: string, run: () => void, durable?: Durable): void => attempt(key, what, run, durable, durable ? hold(key, durable) : false);
  const retryTimer = setInterval(() => {
    for (const [key, held] of failedWrites) {
      failedWrites.delete(key);
      if (held.durable && !held.held) held.held = hold(key, held.durable);
      try {
        held.run();
        wrote(key, held.durable);
      } catch (error) {
        logger.error(`[conversations] ${held.what}: ${error instanceof Error ? error.message : String(error)}`);
        if (++held.tries < WRITE_RETRIES) failedWrites.set(key, held);
        else logger.error(`[conversations] ${held.what} after ${WRITE_RETRIES} retries; given up${held.held ? " until the next start" : ""}`);
        return;
      }
    }
  }, WRITE_RETRY_MS);
  retryTimer.unref();
  router.onClose(() => clearInterval(retryTimer));

  // An answer from before cards were filed files its card where it is, once (the newest answer wins), so a card made
  // from that card later finds its conversation by stem, PR or chat. One an older build left in its own conversation
  // without its title gets it first, as a retried answer does. A card's answers are one job, so an older one never
  // files it while the newest waits for the retry.
  const unfiled = new Map<string, { id: string; at: string }[]>();
  for (const answer of commands.unfiledAnswers()) unfiled.set(answer.card, [...(unfiled.get(answer.card) ?? []), answer]);
  for (const [cardId, answers] of unfiled) {
    write(`card:${cardId}`, `card ${cardId} not filed at start`, () => {
      for (const answer of answers) {
        const home = commands.threadOf(answer.id) ?? answer.id;
        if (ownsNoCard(home)) continue;
        const reply = store.getReply(answer.id);
        const item = reply?.item;
        const title = commands.getChatMessage(answer.id)?.cardTitle ?? reply?.itemTitle;
        if (home === answer.id && title && !commands.threadFiled(home)) commands.patchThread(home, answerTitle(title), answer.at);
        const card: CardItem & { id: string } = { id: cardId, ...(item?.repo ? { repo: item.repo } : {}), ...(item?.pr !== undefined ? { pr: item.pr } : {}), ...(item?.chat ? { chat: item.chat } : {}) };
        commands.fileCard({ card: cardId, thread: home, via: "answer", ...keyOf(card), at: answer.at });
        return;
      }
    });
  }

  // The retry relinks the card as the board has it then.
  for (const need of store.getBoard()?.board.needs ?? []) {
    write(`relink:${need.id}`, `card ${need.id}'s line not relinked at start`, () => {
      const current = store.getBoard()?.board.needs.find((one) => one.id === need.id);
      if (current) relink(current);
    });
  }

  // Each card new to the board, or newly naming its conversation, is filed as it is written. The cards on the board
  // when the server starts are known already, but for those still to be filed: a restart never posts the board again.
  let known = new Set((store.getBoard()?.board.needs ?? []).map((need) => need.id));
  // New cards whose filing threw before it landed, each with the chat's newest line when it was first tried: tried again
  // on the next write, a restart between included. One shown or answered since stays where that line is; any other is
  // placed as the new card it is. A card first tried while the chat cannot be read has no seq yet (null): it waits,
  // untried, for a write that can read it, as no seq guessed is safe. `kept` is what the database holds, null until it
  // has been read.
  let retrying = new Map<string, number | null>();
  let kept: ReadonlyMap<string, number | null> | null = null;
  const loadRetrying = (): void => {
    let read: Map<string, number | null>;
    try {
      read = commands.retryingCards();
    } catch (error) {
      logger.error(`[conversations] cards to file again not read: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    kept = read;
    // Read late, it joins the cards tried meanwhile; a card on both keeps its earlier first try, one with none taking the
    // other's.
    const meanwhile = retrying;
    retrying = new Map(read);
    for (const [id, seq] of meanwhile) {
      const listed = retrying.get(id);
      if (listed === undefined || listed === null || (seq !== null && seq < listed)) retrying.set(id, seq);
    }
    for (const id of read.keys()) known.delete(id);
  };
  loadRetrying();
  // The chat's newest line now, null when it cannot be read.
  const chatSeq = (): number | null => {
    try {
      return commands.chatSeq();
    } catch (error) {
      logger.error(`[conversations] chat not read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
  const keep = (cards: ReadonlyMap<string, number | null>): void => {
    if (kept && cards.size === kept.size && [...cards].every(([id, seq]) => kept!.has(id) && kept!.get(id) === seq)) return;
    try {
      // Unread, the database's list is only added to: writing over it would lose the cards it holds.
      if (!kept) return commands.addRetryingCards(cards);
      commands.setRetryingCards(cards);
      kept = cards;
    } catch (error) {
      logger.error(`[conversations] cards to file again not kept: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  // The cards the board write in hand has filed so far: one that throws after its filing is finished from it.
  const filedThisWrite = new Set<string>();
  // An answer from before card titles were kept takes its reply's title once; later answers carry it.
  write("card-titles", "answers' card titles not kept at start", () => commands.backfillCardTitles((id) => store.getReply(id)?.itemTitle));
  router.onClose(
    store.onBoard((board) => {
      const at = now().toISOString();
      // A card whose replyTo names another card of this write is filed after it, so it follows it in.
      const byId = new Map(board.needs.map((need) => [need.id, need]));
      const depth = (need: (typeof board.needs)[number]): number => {
        let n = 0;
        for (let up = need; typeof up.replyTo === "string" && byId.has(up.replyTo) && n < board.needs.length; n += 1) up = byId.get(up.replyTo)!;
        return n;
      };
      const nextKnown = new Set(board.needs.map((need) => need.id));
      if (!kept) loadRetrying();
      // The cards this write files new are kept first, so a crash or a lost write before it ends still finds them.
      const since = chatSeq();
      const trying = new Map([...retrying, ...board.needs.filter((need) => !known.has(need.id) && !retrying.has(need.id)).map((need) => [need.id, null] as const)]);
      if (since !== null) for (const [id, seq] of trying) if (seq === null) trying.set(id, since);
      keep(trying);
      const nextRetrying = new Map<string, number | null>();
      filedThisWrite.clear();
      // A filed card whose line was never recorded is finished on this write, after a restart too.
      let unposted = new Set<string>();
      try {
        unposted = commands.unpostedCards();
      } catch (error) {
        logger.error(`[conversations] cards left unposted not read: ${error instanceof Error ? error.message : String(error)}`);
      }
      for (const need of [...board.needs].sort((a, b) => depth(a) - depth(b))) {
        if (known.has(need.id) && !unposted.has(need.id) && typeof need.replyTo !== "string" && !need.inChat) continue;
        const tried = trying.get(need.id);
        if (!known.has(need.id) && tried === null) {
          nextKnown.delete(need.id);
          nextRetrying.set(need.id, null);
          continue;
        }
        try {
          // A new card is fresh unless a line since its first try shows it or answers it: one dropped and added again
          // whose placing threw is placed again, never relinked where it was before; one you answered stays by your answer.
          fileCard(need, at, !known.has(need.id) && !(tried !== undefined && tried !== null && commands.cardLineSince(need.id, tried)));
        } catch (error) {
          // A new card that threw before this write filed it is tried again on the next; one filed is finished from its
          // filing, and a known card stays known, so a failure never places it again.
          if (!known.has(need.id) && !filedThisWrite.has(need.id)) {
            nextKnown.delete(need.id);
            nextRetrying.set(need.id, tried ?? null);
          }
          logger.error(`[conversations] card ${need.id} not filed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      known = nextKnown;
      retrying = nextRetrying;
      keep(retrying);
    }),
  );
  // The conversation a card was filed in, for the CLI to say so (or that its answer will start one).
  router.onPrefix("GET", CARD_PREFIX, ({ request, response, url }) => {
    if (!hasBearer(request, config.boardTokenDigest)) requireSession(request);
    const id = decodeSegment(url.pathname.slice(CARD_PREFIX.length), "no such card");
    if (!ID_PATTERN.test(id)) throw new HttpError(404, "no such card");
    const filed = commands.cardConversation(id);
    // A card filed nowhere whose replyTo names nothing: the CLI tells its writer the id was a slip, never a guess.
    const slip = !filed && namesNothing(store.getBoard()?.board.needs.find((one) => one.id === id)?.replyTo);
    json(response, 200, { card: id, conversation: filed ? { id: filed.thread, title: commands.conversationTitle(filed.thread), via: filed.via } : null, ...(slip ? { slip: true } : {}) });
  });

  // Merge into…: your session, or the board token for the tidy. Every message, step and card of one moves into the other.
  router.onPrefix("POST", PREFIX, async ({ request, response, url }) => {
    const rest = url.pathname.slice(PREFIX.length);
    if (!rest.endsWith("/merge")) throw new HttpError(404, "not found");
    const rivet = hasBearer(request, config.boardTokenDigest);
    if (!rivet) {
      requireSameOrigin(request, config.origin);
      requireSession(request);
    }
    const parsed = conversationMergeSchema.safeParse(await readJson(request, PATCH_BODY_MAX));
    if (!parsed.success) {
      json(response, 400, { error: "invalid merge", issues: parsed.error.issues.slice(0, 20) });
      return;
    }
    const raw = decodeSegment(rest.slice(0, -"/merge".length), "no such conversation");
    if (ownsNoCard(raw) || ownsNoCard(parsed.data.into)) throw new HttpError(409, "Updates and Agent Chat never merge");
    // One merged already answers as done, so the tidy can run twice.
    const into = threads.threadFrom(parsed.data.into);
    const from = commands.threadOf(raw) === into ? into : threads.threadFrom(raw);
    if (ownsNoCard(from) || ownsNoCard(into)) throw new HttpError(409, "Updates and Agent Chat never merge");
    if (from === into) {
      if (raw === into) throw new HttpError(409, "a conversation cannot merge into itself");
      json(response, 200, { moved: 0, conversation: detail(into) } satisfies MergeResponse);
      return;
    }
    // Read before the merge moves anything: its folders, not every thread's status.
    const before = threads.places();
    if (before.appOnly.includes(from) !== before.appOnly.includes(into)) throw new HttpError(409, "one of them stays in the app and the other can be shared");
    // Two app-only conversations stay app-only as one, whatever you move it to or whichever ask leads later: `from`'s
    // settings go, so the project that kept them private is filed (Rivet's filing, which no Move or ask overrides) on the
    // one that stays, in the merge's own transaction.
    const kept = before.appOnly.includes(into) ? [into, from].map((id) => before.places.get(id)).flatMap((place) => [place?.filed, place?.project]) : [];
    const project = kept.find((one): one is ThreadProject => typeof one === "string" && APP_ONLY_PROJECTS.has(one as ThreadProject));
    const moved = commands.mergeConversation(from, into, project ? { project, at: now().toISOString() } : undefined);
    out.announce({ id: from });
    out.announce({ id: into });
    json(response, 200, { moved, conversation: detail(into) } satisfies MergeResponse);
  });

  // Split: the lines you typed with no Reply before 2026-11-17 (later ones stay in their topic) that the page's
  // conversation took in move out into conversations of their own, with what chains to them. `dryRun` plans it and
  // changes nothing.
  router.on("POST", "/api/conversations/split", async ({ request, response }) => {
    const rivet = hasBearer(request, config.boardTokenDigest);
    if (!rivet) {
      requireSameOrigin(request, config.origin);
      requireSession(request);
    }
    const parsed = conversationSplitSchema.safeParse(await readJson(request, PATCH_BODY_MAX));
    if (!parsed.success) {
      json(response, 400, { error: "invalid split", issues: parsed.error.issues.slice(0, 20) });
      return;
    }
    const only = parsed.data.conversation === undefined ? null : threads.threadFrom(parsed.data.conversation);
    if (only !== null && ownsNoCard(only)) throw new HttpError(409, "Updates and Agent Chat never split");
    const cardReplyTo = new Map((store.getBoard()?.board.needs ?? []).flatMap((need) => (typeof need.replyTo === "string" ? [[need.id, need.replyTo] as const] : [])));
    const plan = commands.splitPlan(only, cardReplyTo);
    const dryRun = parsed.data.dryRun === true;
    if (!dryRun && plan.length > 0) {
      // Each split conversation's app-only project, from the same view the merge reads (its ask and the titler count too).
      const before = threads.places();
      const appOnly = new Map(
        [...before.places].flatMap(([id, place]) => {
          if (!before.appOnly.includes(id)) return [];
          const project = [place.filed, place.project].find((one): one is ThreadProject => typeof one === "string" && APP_ONLY_PROJECTS.has(one as ThreadProject));
          return project ? [[id, project] as const] : [];
        }),
      );
      commands.splitConversations(plan, appOnly, now().toISOString());
      for (const group of plan) {
        out.announce({ id: group.from });
        out.announce({ id: group.root });
      }
    }
    json(response, 200, {
      dryRun,
      conversations: plan.map((group) => ({ id: group.root, from: group.from, title: group.title, messages: group.messages.length, cards: group.cards.length })),
      messages: plan.reduce((sum, group) => sum + group.messages.length, 0),
      cards: plan.reduce((sum, group) => sum + group.cards.length, 0),
    } satisfies SplitResponse);
  });

  /** Every answer, and an answer retried (its message may have been lost to a restart or an error). */
  const gotIt = (id: string) => {
    const card = store.getBoard()?.board.needs.find((need) => need.id === id);
    return card !== undefined && isGotIt(card);
  };
  const onAnswer = (reply: Reply) => {
    // Seen on an update card says nothing to anyone.
    if (reply.decision === "seen") return;
    // Nor does Got it on a news card: it only drops the card.
    // A retried tap (same clientId) comes after the card left the board, or after its id went to another card: its reply
    // was handled as it landed, which a bare Got it on any other decision card never is.
    if (bareGotIt(reply) && (gotIt(reply.itemId) || (reply.handled && reply.item.kind === DECISION))) return;
    // A failed step leaves the answer standing (the card, GitHub and Rivet's line still have it), and its 201 goes out.
    const { what, run } = answerLine(reply.id, reply);
    write(`answer:${reply.id}`, what, run, { kind: "answer", payload: { reply: reply.id } });
  };
  /** A card answer's line; a replay reads the reply, and one gone since has nothing to add. */
  function answerLine(id: string, given?: Reply): HeldWrite {
    return {
      what: `card answer ${id} not added to a conversation`,
      run: () => {
        const reply = given ?? store.getReply(id);
        if (reply) answered(reply);
      },
    };
  }

  router.onClose(store.onReply(onAnswer));

  // Rivet's note under a card you answered is a reply to your answer in its conversation, and your answer shows it
  // was read.
  let notes = 0;
  const started = now().getTime();
  router.onClose(
    store.onCardNote((note) => {
      // Its time and a count, never a random draw, past any id a line or a held write already has: the count starts again
      // at each start, and the wall clock can step back across one.
      // A read that throws gives the id this start's time too, which no earlier start's note has, so the note is still
      // held and tried, never taken as one already in.
      let id = `note-${Date.parse(note.at)}-${(notes += 1)}`;
      try {
        const held = new Set(commands.heldWrites().map((row) => row.key));
        while (commands.getChatMessage(id) || held.has(`note:${id}`) || failedWrites.has(`note:${id}`)) id = `note-${Date.parse(note.at)}-${(notes += 1)}`;
      } catch (error) {
        id = `note-${Date.parse(note.at)}-${notes}-${started}`;
        logger.error(`[conversations] card note ${id} not checked as unused: ${error instanceof Error ? error.message : String(error)}`);
      }
      const { what, run } = cardNote({ ...note, id });
      write(`note:${id}`, what, run, { kind: "card-note", payload: { ...note, id } });
    }),
  );

  /**
   * Whether an answer to `card` is still to go in, to the retry or held for a start: a note on the card waits for it.
   * One whose line is in already (its row left held by a failed drop) keeps no note waiting.
   */
  const answerPending = (card: string): boolean =>
    [...new Set([...failedWrites.keys(), ...commands.heldWrites().map((row) => row.key)])].some((key) => {
      if (!key.startsWith("answer:")) return false;
      const id = key.slice("answer:".length);
      return store.getReply(id)?.itemId === card && !commands.getChatMessage(id);
    });

  /**
   * Rivet's note as its line `id`, which a retry or a replay after a restart never adds twice. It waits (throws,
   * to the retry) while an answer to the card is still to go in, so it is neither dropped nor put under an older answer;
   * a line already written stays under the answer it went under.
   */
  function cardNote({ card, text, at, id }: { card: string; text: string; at: string; id: string }): HeldWrite {
    return {
      what: `card note on ${card} not added to its conversation`,
      run: () => {
        let message = commands.getChatMessage(id);
        if (!message && answerPending(card)) throw new Error("its card's answer is not in yet");
        const answer = message ? (message.replyTo ? commands.getChatMessage(message.replyTo) : null) : commands.cardAnswer(card);
        if (!answer) return;
        if (!message) {
          const quote = commands.quoteOf(answer.id) ?? undefined;
          // The reply is written before your answer reads "replied below", so a write that fails leaves no such mark over
          // nothing; a mark that fails is made on the retry. It pushes as it goes in, as say.mjs's does (only an ack is
          // silent), so a mark that fails never loses the push, and a line written already never pushes again.
          message = commands.addChatMessage({ id, from: "rivet", text, at, replyTo: answer.id, quote });
          const conversation = message.threadId ?? message.id;
          if (conversation !== TEAM_ROOM_ID) void push.notify(rivetPayload(text, { id: conversation, title: commands.conversationTitle(conversation) }, message.id), "card", `rivet:${message.id}`).catch(() => {});
        }
        // Your answer is broadcast first: the list's row then ends on the reply. A mark done again never replaces a newer one.
        if (commands.setAck(answer.id, "replied below", at, true)) out.broadcast(commands.getChatMessage(answer.id)!);
        out.broadcast(message);
      },
    };
  }

  // The writes a restart or a give-up cut off, held in the command store, are done again as the listener first tried them,
  // each to the retry when it throws. One of a kind this build does not know is kept for one that does.
  const replays: Record<string, (payload: Record<string, unknown>) => HeldWrite> = {
    answer: (payload) => answerLine(String(payload.reply)),
    "card-note": (payload) => cardNote({ card: String(payload.card), text: String(payload.text), at: String(payload.at), id: String(payload.id) }),
  };
  let held: ReturnType<CommandStore["heldWrites"]> = [];
  try {
    held = commands.heldWrites();
  } catch (error) {
    logger.error(`[conversations] held writes not read at start: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const row of held) {
    const replay = replays[row.kind];
    let payload: unknown = null;
    try {
      payload = JSON.parse(row.payload);
    } catch {
      // Unreadable: kept, as an unknown kind is.
    }
    if (!replay || typeof payload !== "object" || payload === null) {
      logger.error(`[conversations] held write ${row.key} (${row.kind}) not replayed: kept`);
      continue;
    }
    const { what, run } = replay(payload as Record<string, unknown>);
    attempt(row.key, what, run, { kind: row.kind, payload }, true);
  }
}
