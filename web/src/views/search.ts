import "./sheets.css";

import { stepsOf } from "../../../src/shared/answers.js";
import { chatRepo } from "../../../src/shared/board.js";
import { NO_REPO } from "../../../src/shared/repos.js";
import { MIN_QUERY, rankSearch, type SearchItem, type SearchTarget } from "../../../src/shared/search.js";
import { ticketOf } from "../../../src/shared/ticket.js";
import type { Worker } from "../../../src/shared/workers.js";
import * as api from "../api.js";
import { button, h } from "../dom.js";
import { failedWords } from "./reading.js";
import { opsData, refreshOps } from "../ops-data.js";
import { app, changed, go, navStamp } from "../state.js";
import { typedEnd, typedLine } from "../rivet-words.js";
import { useTap } from "../usage.js";
import { showAnswered } from "./answered.js";
import { comingRowRepo, shownComing } from "./board.js";
import { setComingFilter } from "./coming-filter.js";
import { showCard, showList } from "./feed.js";
import { focusSection } from "./ops.js";
import { closeSheet } from "./sheet.js";
import { openWorkerSheet } from "./worker-sheet.js";
import { onSessionReset, sameSession } from "../session.js";
import { registerSearchSource, searchSources } from "./search-sources.js";
import { RIVET_NAME, chatName } from "../../../src/shared/names.js";

// The header search. Each source turns data the app already holds into items;
// another area adds its own with registerSearchSource.

export { registerSearchSource, searchSources, type SearchSource } from "./search-sources.js";

const DEBOUNCE_MS = 180;
const HISTORY_FAILED = "Couldn't search history.";
let workers: Worker[] = [];
/** Whether the workers have been read: "failed" while none has and the last read failed. */
let workersRead: "no" | "yes" | "failed" = "no";
onSessionReset(() => {
  workers = [];
  workersRead = "no";
});

function readWorkers(): Promise<void> {
  // A read out at a sign-out lands in no later session.
  const current = sameSession();
  return api.getWorkers().then(
    (response) => {
      if (!current()) return;
      workers = response.workers;
      workersRead = "yes";
    },
    () => {
      // Over a list read before, its hits stay; with none, the status line says the workers are missing.
      if (current() && workersRead !== "yes") workersRead = "failed";
    },
  );
}

/** The sources a failed read left with nothing read, so none of their hits can show: named in the status line. */
export function unreadSources(): string[] {
  const names: string[] = [];
  if (workersRead === "failed") names.push("workers");
  if (!opsData.ops && opsData.error) names.push("Ops");
  if (!opsData.timeline && opsData.timelineError) names.push("the timeline");
  return names;
}

/** "Couldn't load workers and Ops." for the sources `unreadSources` names; "" for none. */
export function unreadWords(names: readonly string[]): string {
  if (!names.length) return "";
  const list = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
  return failedWords(list);
}

/** Reads again each source left unread: Ops (with its timeline), and the workers, or the workers whatever when `workersToo`. */
function readSources(workersToo = false): Promise<unknown> {
  return Promise.all([!opsData.at || (!opsData.ops && opsData.error) || (!opsData.timeline && opsData.timelineError) ? refreshOps() : null, workersToo || workersRead !== "yes" ? readWorkers() : null]);
}

/** The title a chat set on its ticket, so search finds the chat by it. */
const ticketTitleOf = (chat: string, repo: string | undefined) => ticketOf(opsData.tickets ?? [], { repo: repo ?? NO_REPO, chat })?.title ?? "";

registerSearchSource("board", () => {
  const board = app.board?.board;
  if (!board) return [];
  const items: SearchItem[] = [];
  for (const need of board.needs)
    items.push({ kind: "card", key: `card:${need.id}`, title: need.title, detail: [need.ask, ...stepsOf(need), need.chat ? chatName(need.chat) : "", need.pr ? `#${need.pr}` : ""].filter(Boolean).join(" "), open: { type: "card", id: need.id } });
  for (const chat of board.chats)
    // Keyed by repo too: two repos' chats can share a name, and a key is kept once.
    items.push({ kind: "chat", key: `chat:${chatRepo(chat) ?? ""}/${chat.name}`, title: chatName(chat.name), detail: [chatRepo(chat) ?? "", chat.state, chat.doing, typeof chat.what === "string" ? chat.what : "", typeof chat.stage === "string" ? chat.stage : ""].filter(Boolean).join(" "), open: { type: "chat", name: chat.name, ...(chatRepo(chat) ? { repo: chatRepo(chat) } : {}) } });
  for (const item of shownComing(board)) {
    const repo = comingRowRepo(board.chats, item);
    items.push({
      kind: "coming",
      key: `coming:${repo === null ? `?${item.chat}` : (repo ?? "")}/${item.pr ?? `${item.app ?? ""}:${item.title}`}`,
      title: item.title,
      detail: [item.app, item.what, item.pr ? `#${item.pr}` : "", "coming"].filter(Boolean).join(" "),
      open: { type: "tab", tab: "feed", section: "coming" },
    });
  }
  for (const item of board.shipped)
    items.push({ kind: "shipped", key: `shipped:${item.pr ? `${item.repo ?? ""}#${item.pr}` : item.title}`, title: item.title, detail: [item.pr ? `#${item.pr}` : "", "shipped", item.liveNote].filter(Boolean).join(" "), open: { type: "tab", tab: "agents", section: "timeline" } });
  return items;
});

registerSearchSource("replies", () =>
  app.recent.map((reply) => ({
    kind: "reply" as const,
    key: `reply:${reply.id}`,
    title: reply.itemTitle,
    detail: [reply.decision, reply.choice, reply.text].filter(Boolean).join(" "),
    ...(reply.text ? { detailTyped: reply.text } : {}),
    at: reply.at,
    open: { type: "reply", id: reply.id } as const,
  })),
);

registerSearchSource("workers", () =>
  workers.map((worker) => ({
    kind: "worker" as const,
    key: `worker:${worker.id}`,
    title: ticketTitleOf(worker.chat, worker.repo) || chatName(worker.chat),
    detail: [chatName(worker.chat), ticketTitleOf(worker.chat, worker.repo), worker.name, worker.state, worker.doing, worker.repo.split("/").pop()].filter(Boolean).join(" "),
    repo: worker.repo,
    open: { type: "worker", id: worker.id } as const,
  })),
);

registerSearchSource("ops", () => {
  const items: SearchItem[] = [];
  for (const pr of opsData.ops?.github?.prs ?? [])
    items.push({
      kind: "pr",
      key: `pr:${pr.repo}#${pr.number}`,
      title: `#${pr.number} ${pr.title}`,
      detail: [pr.repo.split("/").pop(), pr.author, ...(pr.draft ? ["draft"] : []), ...pr.labels, ...pr.checks.failing].join(" "),
      at: pr.updatedAt,
      repo: pr.repo,
      open: { type: "url", url: pr.url },
    });
  for (const day of opsData.timeline?.days ?? [])
    for (const event of day.events)
      items.push({
        kind: "timeline",
        key: event.number ? `pr:${event.repo}#${event.number}` : event.app ? `deploy:${event.app}:${event.title}` : `${event.kind}:${event.title}`,
        title: event.number ? `#${event.number} ${event.title}` : event.title,
        detail: `${event.kind} ${day.day}`,
        at: event.at,
        repo: event.repo,
        open: event.url ? { type: "url", url: event.url } : { type: "tab", tab: "agents", section: "timeline" },
      });
  return items;
});

const KIND_LABEL: Record<string, string> = {
  card: "Card",
  coming: "Coming",
  shipped: "Shipped",
  reply: "Your answer",
  worker: "Worker",
  chat: "Agent",
  get message() {
    return `${RIVET_NAME} chat`;
  },
  pr: "Pull request",
  timeline: "Timeline",
};

const KIND_TONE: Record<string, string> = { card: "bad", pr: "info", worker: "warn", timeline: "info" };

/** A hit's title, the end of it that is his own words as he typed them. */
function titleOf(item: SearchItem): HTMLElement {
  const title = typedLine(item.title, item.titleTyped);
  return h("span", { class: "srch-title", attrs: title.attrs }, ...title.children);
}

/** Every local source's items; a source that throws is left out, and its name added to `failed` when given. */
export async function localItems(query = "", failed?: string[]): Promise<SearchItem[]> {
  const all = await Promise.all(
    [...searchSources].map(([name, source]) =>
      Promise.resolve(query)
        .then(source)
        .catch(() => {
          failed?.push(name);
          return [] as SearchItem[];
        }),
    ),
  );
  return all.flat();
}

/** Bumped by every pick: a reply still loading for an earlier one no longer navigates. */
let picks = 0;

export function openTarget(target: SearchTarget): void {
  const pick = ++picks;
  closeSheet();
  if (target.type === "card") {
    showCard(target.id);
  } else if (target.type === "tab") {
    if (target.tab === "feed") {
      if (target.section === "coming") setComingFilter("all");
      showList();
    } else if (target.section) {
      focusSection(target.section);
    } else {
      go(target.tab);
      changed();
    }
  } else if (target.type === "chat") {
    // Its worker's sheet, idle or blocked too; a target naming no repo is the one live chat of the name.
    const named = app.workers?.workers.filter((item) => item.chat === target.name) ?? [];
    const worker = target.repo ? named.find((item) => item.repo === target.repo) : named.length === 1 ? named[0] : undefined;
    if (worker) openWorkerSheet(worker);
    else {
      app.tab = "progress";
      changed();
    }
  } else if (target.type === "reply") {
    // An answer opens on Cards › Answered, its row lit.
    const id = target.id;
    const known = app.recent.find((reply) => reply.id === id);
    if (known) showAnswered(known);
    else {
      const stamp = navStamp();
      const current = () => pick === picks && navStamp() === stamp;
      api.getReply(id).then(
        (reply) => current() && showAnswered(reply),
        () => current() && showAnswered(),
      );
    }
  } else if (target.type === "message") {
    app.chatFocus = target.id;
    app.tab = "chat";
    changed();
  } else if (target.type === "url") {
    if (/^https:\/\//.test(target.url)) window.open(target.url, "_blank", "noopener,noreferrer");
  } else {
    const worker = workers.find((item) => item.id === target.id);
    if (worker) openWorkerSheet(worker);
  }
}

let timer: number | null = null;
let generation = 0;

export function mount(el: HTMLElement): void {
  unmount();
  const input = h("input", {
    class: "srch-input",
    attrs: { type: "search", placeholder: "Cards, PRs, agents…", "aria-label": "Search", autocomplete: "off", enterkeyhint: "search" },
  });
  const status = h("p", { class: "srch-status", attrs: { role: "status" } }, `Type ${MIN_QUERY} or more letters.`);
  const list = h("ul", { class: "srch-results" });
  // A history search that failed says so, with Try again, never a false "No matches."
  // Pressed, it hides while the search runs, so the field keeps the focus (and Enter); typing hides it too, and its
  // pending search is dropped for the press's own, so only one goes out.
  // A source left unread is read again first, so the search it runs can hold its hits.
  const retry = button(
    "Try again",
    () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      input.focus();
      if (!unreadSources().length) return void run();
      retry.hidden = true;
      const mine = generation;
      void readSources().then(() => {
        if (mine === generation && input.isConnected) void run();
      });
    },
    "ghost srch-retry",
    false,
    "search.retry",
  );
  retry.hidden = true;
  el.replaceChildren(h("div", { class: "srch" }, input, status, retry, list));

  const show = (results: SearchItem[], query: string, pending: boolean, failed = false) => {
    // A source whose read failed with nothing read is named, with Try again, so its missing hits are never "No matches."
    const missing = query.trim().length < MIN_QUERY ? "" : unreadWords(unreadSources());
    retry.hidden = !failed && !missing;
    if (failed) {
      const found = results.length ? `${results.length} ${results.length === 1 ? "match" : "matches"}. ` : "";
      status.textContent = `${found}${HISTORY_FAILED}${missing ? ` ${missing}` : ""}`;
    }
    list.replaceChildren(
      ...results.map((item) =>
        h(
          "li",
          {},
          h(
            "button",
            { class: "srch-hit box", attrs: { type: "button", "data-use": item.kind === "reply" ? "search.hit.answer" : item.kind === "chat" ? "search.hit.agent" : item.kind === "message" ? "search.hit.chat" : `search.hit.${item.kind}` }, on: { click: () => openTarget(item.open) } },
            h("span", { class: `srch-kind t-${KIND_TONE[item.kind] ?? "idle"}` }, KIND_LABEL[item.kind] ?? "Result"),
            titleOf(item),
            item.detail ? h("span", { class: "srch-detail" }, ...typedEnd(item.detail, item.detailTyped)) : null,
          ),
        ),
      ),
    );
    if (failed) return;
    const found = query.trim().length < MIN_QUERY
      ? `Type ${MIN_QUERY} or more letters.`
      : results.length
        ? `${results.length} ${results.length === 1 ? "match" : "matches"}${pending ? ", searching history…" : ""}`
        : pending
          ? "Searching…"
          : "No matches.";
    status.textContent = missing ? `${found.endsWith(".") || found.endsWith("…") ? found : `${found}.`} ${missing}` : found;
  };

  const run = async () => {
    const query = input.value;
    const mine = ++generation;
    retry.hidden = true;
    if (query.trim().length < MIN_QUERY) return show([], query, false);
    // Chat's own history search reads the server too, so its failure counts as a failed history search; the other
    // sources read only memory.
    const failed: string[] = [];
    const local = await localItems(query.trim(), failed);
    if (mine !== generation) return;
    show(rankSearch(local, query, Date.now()), query, true);
    const history = await api.searchHistory(query.trim()).then(
      (response) => response.results,
      () => null,
    );
    if (mine !== generation) return;
    show(rankSearch([...local, ...(history ?? [])], query, Date.now()), query, false, history === null || failed.includes("chat-history"));
  };

  input.addEventListener("input", () => {
    // An answer to what was typed before never shows under this.
    generation += 1;
    retry.hidden = true;
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => void run(), DEBOUNCE_MS);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    const first = list.querySelector("button");
    if (!(first instanceof HTMLButtonElement)) return;
    useTap("search.enter");
    first.click();
  });
  // The sheet focuses its Close button; search wants the field.
  queueMicrotask(() => input.focus());

  // Ops is read once, or again when its last read failed with nothing read; the workers each time. A search typed
  // while they were out runs again once they land, when one was unread (never read, or failed) before or still is
  // after, so the status line and the hits follow what was read.
  const unreadBefore = workersRead !== "yes" || !opsData.at || unreadSources().length > 0;
  void readSources(true).then(() => {
    if (!input.isConnected || input.value.trim().length < MIN_QUERY) return;
    if (!unreadBefore && !unreadSources().length) return;
    // The typed search's own wait is dropped for this run, so one search goes out.
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    void run();
  });
}

export function unmount(): void {
  if (timer !== null) window.clearTimeout(timer);
  timer = null;
  generation += 1;
}
