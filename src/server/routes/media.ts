import { MEDIA_CURSOR, MEDIA_PAGE_MAX, type MediaItem, type MediaPage } from "../../shared/media.js";
import { EARLIER_REF, type CommandStore } from "../commandstore.js";
import { HttpError, json } from "../httputil.js";
import type { Router } from "./router.js";

/**
 * The Media tab: every photo and video Rivet sent you. Each board write records its cards' media (the board as the
 * app starts, too, so cards from before the record are in it, then the rest of the store as earlier cards); chat media
 * are recorded as CommandStore stores them.
 */
export function registerMedia(router: Router, commands: CommandStore): void {
  const { store, requireSession, now, logger } = router.deps;
  commands.recordCards(store.getBoard()?.board.needs ?? [], now().toISOString(), true);
  commands.recordEarlier();
  // The board is already written when this hears it: a record that throws is logged, never a 500 whose resend writes the
  // card again. The next board write that still holds the card records its media; one gone by then is never recorded.
  router.onClose(
    store.onBoard((board) => {
      try {
        commands.recordCards(board.needs, now().toISOString());
      } catch (error) {
        logger.error(`[media] cards' media not recorded after a board write: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );

  router.on("GET", "/api/media", ({ request, response, url }) => {
    requireSession(request);
    const cursor = url.searchParams.get("before");
    const match = cursor === null ? null : MEDIA_CURSOR.exec(cursor);
    if (cursor !== null && !match) throw new HttpError(400, "invalid cursor");
    const rows = commands.mediaSeen(match ? { at: match[1]!, seq: Number(match[2]) } : null, MEDIA_PAGE_MAX);
    const page = rows.slice(0, MEDIA_PAGE_MAX);
    const onBoard = new Set((store.getBoard()?.board.needs ?? []).map((need) => need.id));
    const items = page.map((row): MediaItem => {
      const item: MediaItem = { sha: row.sha, type: row.type, at: row.at, source: row.source, title: row.title ?? "" };
      if (row.poster) item.poster = row.poster;
      if (row.source === "chat") {
        const conversation = row.conversation ?? row.ref;
        item.title = commands.conversationTitle(conversation) ?? "Chat";
        // A message the retention sweep deleted keeps its photo here, with nothing to open.
        if (commands.getChatMessage(row.ref) !== null) item.chat = { conversation, message: row.ref };
        return item;
      }
      if (row.ref.startsWith(EARLIER_REF)) return item;
      item.card = { id: row.ref, onBoard: onBoard.has(row.ref) };
      return item;
    });
    const last = page.at(-1);
    const body: MediaPage = { items, next: rows.length > MEDIA_PAGE_MAX && last ? `${last.at}~${last.seq}` : null };
    json(response, 200, body);
  });
}
