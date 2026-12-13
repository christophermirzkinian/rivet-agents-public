import "./agents.css";

import { isGotIt, isUpdate } from "../../../src/shared/answers.js";
import { kanban, type KanbanCard } from "../agents-logic.js";
import { copySummaryText } from "../agents-summary.js";
import { button, h } from "../dom.js";
import { freshPrs, opsData, refreshOps, refreshRecords } from "../ops-data.js";
import { app, boardRead, crewLapsed, deck, laterCards, readAgain } from "../state.js";
import { copySummary } from "./agents-copy.js";
import { readList } from "./ops-plan.js";
import { READ_WORDS } from "./progress-mark.js";
import { failedWords, STALE_WORDS } from "./reading.js";

// Every agent chat as one list, read by the Copy summary on Rivet's sheet.

/** The cards waiting on you: the deck and your Later ones, no update or Got it cards (the desks' Rivet pop-up reads the same). */
export const needs = () => [...deck(), ...laterCards()].filter((need) => !isUpdate(need) && !isGotIt(need));

/** Every agent chat as the app holds it now. */
export function cards(now = Date.now()): KanbanCard[] {
  const board = app.board?.board;
  const ops = opsData.ops;
  return kanban({
    now,
    // A crew snapshot past its age says nothing about who is open now (as the desks read it).
    workers: crewLapsed() ? [] : (app.workers?.workers ?? []).filter((worker) => !worker.rivet),
    chats: board?.chats ?? [],
    coming: board?.coming ?? [],
    cards: needs(),
    prs: ops ? freshPrs(ops) : null,
    prsFailed: ops?.github?.sources?.prs.failed ?? [],
    timeline: opsData.timeline,
    ownerHolds: opsData.ownerHolds,
    claims: null,
  });
}

/** Rivet's sheet: one Copy summary, on a phone and a computer alike. */
export function copyButtons(): HTMLElement {
  return copySummary([
    {
      label: "Copy summary",
      text: () => withReads(copySummaryText(cards(), needs(), Date.now())),
      // Before a board is read it would say nothing is new: the desk's words instead.
      notYet: () => {
        const read = boardRead();
        return read === "loaded" ? null : READ_WORDS[read];
      },
    },
  ]);
}

const BOARD = "the chats and cards";
const CREW = "who has chats open";
const HOLDS = "the holds on PRs";
const MERGES = "the merged PRs";

/**
 * What the summary reads whose latest read failed: `unread` with none read (or a crew past its age, which the summary
 * leaves out, whatever failed), `stale` over the last read. A held PR loses its "for your OK" with its holds unread.
 */
export function summaryReads(): { unread: string[]; stale: string[] } {
  const unread: string[] = [];
  const stale: string[] = [];
  // A refresh that failed over the board read before, as the band's staleRead (home.ts) tells it.
  if (app.loadedAt !== null && boardRead() === "loaded" && (app.offline || app.notice)) stale.push(BOARD);
  if (crewLapsed()) unread.push(CREW);
  else if (app.workersFailed) (app.workers ? stale : unread).push(CREW);
  if (opsData.ownerHoldsFailed) (opsData.ownerHolds ? stale : unread).push(HOLDS);
  if (opsData.timelineError) (opsData.timeline ? stale : unread).push(MERGES);
  return { unread, stale };
}

/** The copied summary with a line under its heading for what could not be read: it is read away from the app. */
function withReads(text: string): string {
  const { unread, stale } = summaryReads();
  const lines = [unread.length ? `Couldn't load ${readList(unread)}, so this may leave some out.` : null, stale.length ? `Couldn't refresh ${readList(stale)}: this shows the last read.` : null].filter((one) => one !== null);
  if (!lines.length) return text;
  const [head, ...rest] = text.split("\n\n");
  return [head, lines.join("\n"), ...rest].join("\n\n");
}

/** Try again on what the summary could not read: reads it now, rather than at the next poll. */
function retryReads(): void {
  const { unread } = summaryReads();
  if (unread.includes(CREW)) void readAgain();
  if (unread.includes(HOLDS)) refreshRecords();
  if (unread.includes(MERGES)) void refreshOps();
}

/** Over Copy summary: with a read never landed, that it couldn't load and Try again; over the last read, the stale line. */
export function readsNote(): HTMLElement[] {
  const { unread, stale } = summaryReads();
  return [
    ...(stale.length ? [h("p", { class: "reading-stale", attrs: { role: "status" } }, STALE_WORDS)] : []),
    ...(unread.length ? [h("p", { class: "agents-unread", attrs: { role: "status" } }, failedWords(readList(unread))), button("Try again", retryReads, "primary agents-retry", false, "agents.retry")] : []),
  ];
}
