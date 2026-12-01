import { FILE_EXTENSIONS, fileTypeOf, isAvType, MAX_CHAT_FILES, MAX_SEND_BYTES, type FileRef } from "../../../src/shared/board.js";
import { MAX_CHAT_IMAGES, type ChatFile } from "../../../src/shared/command.js";
import { ApiError, uploadImage } from "../api.js";
import { uploadResumable } from "../uploads.js";
import { agentNoun } from "../cloud-agent.js";
import { button, describe, h, keepFocus, svg } from "../dom.js";
import { prepareImage } from "../image.js";
import { fetchDocument, fileSize, openDocument, previewKind, VIEWER_MAX_BYTES } from "./documents.js";
import { openImages } from "./lightbox.js";

// The attach button and its preview, for the Chat composer, the card answer sheet and the desktop comment box alike:
// several photos and several files. A photo is prepared and uploaded as soon as it is picked, and a file uploaded as
// it is, so Send only has to name them. State lives with the caller, so a view that is rebuilt (the card sheet) shows
// the same attachments again.

export { VIEWER_MAX_BYTES };

/** A paper clip: the button takes photos and documents alike. */
const CLIP =
  '<svg viewBox="0 0 24 24"><path d="M20 11.5l-7.8 7.8a5 5 0 01-7.1-7.1l8.5-8.5a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4l7.8-7.8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const PHOTO =
  '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="9" cy="10.5" r="1.8" fill="currentColor"/><path d="M4.5 17.5l5-4.5 3.5 3 2.5-2 4 3.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/></svg>';

export const PHOTO_FAILED = "The photo didn't upload. Try again or remove it.";
export const FILE_FAILED = "The file didn't upload. Try again or remove it.";
/** The server out of room (507): no signal problem, so the owner is told so rather than to check it. */
export const FILE_NO_ROOM = "There's no room on the server for this file right now. Try again later or remove it.";
export const FILE_REFUSED = "That file type can't be sent. Attach photos, videos, music, PDFs, text files, Office documents, emails, ZIPs or GLB models.";
/** The send cap in words: "500 MB", "2 GB". */
export const capWords = (bytes: number) => (bytes >= 1024 ** 3 ? `${+(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);
export const FILE_TOO_BIG = `That file is over ${capWords(MAX_SEND_BYTES)}. Send a smaller one.`;
export const AV_TOO_BIG = `That video or sound file is over ${capWords(MAX_SEND_BYTES)}. Send a shorter one.`;

/** What the picker offers: photos, and the documents, videos and sound the server takes, by extension and by type (iOS lists both). */
export const ACCEPT = ["image/*", ...Object.keys(FILE_EXTENSIONS).map((extension) => `.${extension}`), ...new Set(Object.values(FILE_EXTENSIONS))].join(",");

const PHOTO_EXTENSION = /\.(?:jpe?g|png|heic|heif|webp)$/i;

/**
 * How a picked file travels: a photo is redrawn, a document, video or sound file goes as it is, anything else is
 * refused at once. A GIF goes as a file, as a redraw would stop it moving.
 */
export function sortPick(file: File): { kind: "photo" } | { kind: "file" } | { kind: "refused"; reason: string } {
  const type = fileTypeOf(file.name);
  // Some pickers give a photo no type, or a generic one: its extension says it is a photo, and the redraw checks it is.
  if (type !== "image/gif" && (file.type.startsWith("image/") || PHOTO_EXTENSION.test(file.name))) return { kind: "photo" };
  if (!type) return { kind: "refused", reason: FILE_REFUSED };
  return file.size > MAX_SEND_BYTES ? { kind: "refused", reason: isAvType(type) ? AV_TOO_BIG : FILE_TOO_BIG } : { kind: "file" };
}

const DOC =
  '<svg viewBox="0 0 24 24"><path d="M6 3h8l5 5v13H6z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/><path d="M14 3v5h5M9 13h7M9 17h7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';

/** A PDF: the page with its corner turned and a PDF band across it. */
const PDF_DOC =
  '<svg viewBox="0 0 24 24"><path d="M6 3h8l5 5v13H6z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/><path d="M14 3v5h5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/><rect x="2" y="11" width="16" height="8" rx="1.5" fill="#d93025"/><text x="10" y="17.4" text-anchor="middle" font-family="system-ui, sans-serif" font-size="6.4" font-weight="800" fill="#fff">PDF</text></svg>';

/**
 * A document as the strip and the bubbles show it: its icon and its name, and under the name its size when it is known
 * (Rivet's PDF, say.mjs --file).
 */
export function fileChip(name: string, bytes?: number): HTMLElement {
  // The stem gives way to an ellipsis; the extension always shows, so a long name still says what kind of file it is.
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  const pdf = extension.toLowerCase() === ".pdf";
  const shown = h("span", { class: "file-chip-name" }, h("span", { class: "file-chip-stem" }, stem), extension ? h("span", { class: "file-chip-ext" }, extension) : null);
  return h(
    "span",
    { class: `file-chip${bytes === undefined ? "" : " file-chip-sized"}`, attrs: { title: name } },
    svg(pdf ? PDF_DOC : DOC, "file-chip-icon"),
    bytes === undefined
      ? shown
      : h("span", { class: "file-chip-text" }, shown, h("span", { class: "file-chip-size" }, `${pdf ? "PDF" : extension.slice(1).toUpperCase() || "File"} · ${fileSize(bytes)}`)),
  );
}

const CROSS = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>';

/** One photo, or one document (`doc`), in the Chat composer's strip. */
export interface Photo {
  /** The uploaded image's sha256, once the server has it. */
  image: string | null;
  /** A blob: URL of the prepared image, once it is ready. */
  preview: string | null;
  busy: boolean;
  error: string | null;
  /** Stops this photo's upload and frees the upload queue for the photos after it. */
  cancel?: () => void;
  /** A document rather than a photo: its name to show (the picked file's, then the server's), and its ref once uploaded. */
  doc?: { name: string; file: FileRef | null };
  /** A document's upload as it goes. */
  progress?: Progress;
  /** Starts a document's stopped upload again. */
  retry?: () => void;
}

/** How far a document's upload has got (a-18). */
export interface Progress {
  sent: number;
  total: number;
  /** Bytes the server is known to hold: what a dropped connection cannot lose. */
  safe: number;
  /** The connection dropped: the upload carries on by itself when it comes back. */
  waiting: boolean;
  /** [time, bytes sent] over the last few seconds, for the rate. */
  readings: [number, number][];
  /** When this run of sending began: no time is guessed in its first seconds. */
  since: number;
  /** The time left in words, once the rate has settled. */
  left: string | null;
}

const MB = 1024 * 1024;
/**
 * The rate is read over this long, so the time left holds steady: the browser counts bytes as they fill its send
 * buffer, in bursts, and over 5 s a steady 1 MB/s line read anywhere from 10 to 50 seconds left (a-18 repro).
 */
const RATE_WINDOW_MS = 20_000;
/** No time left is shown until sending has gone on this long. */
const RATE_SETTLE_MS = 3000;

export function newProgress(total: number, now = Date.now()): Progress {
  return { sent: 0, total, safe: 0, waiting: false, readings: [], since: now, left: null };
}

/** Megabytes in whole numbers once a file is 10 MB or more; a part sent is rounded down, so it never reads as done early. */
function megabytes(bytes: number, total: number, down = true): string {
  const digits = total >= 10 * MB ? 0 : 1;
  const scale = 10 ** digits;
  const value = (down ? Math.floor : Math.round)((bytes / MB) * scale) / scale;
  return value.toFixed(digits);
}

/** "112 of 180 MB". */
export function amountSent(sent: number, total: number): string {
  if (total < MB) return `${Math.floor(sent / 1024)} of ${Math.max(1, Math.round(total / 1024))} KB`;
  return `${megabytes(sent, total)} of ${megabytes(total, total, false)} MB`;
}

/** "112 MB is safe on the server." */
export function safeWords(progress: Progress): string {
  const amount = progress.total < MB ? `${Math.floor(progress.safe / 1024)} KB` : `${megabytes(progress.safe, progress.total)} MB`;
  return `${amount} is safe on the server.`;
}

export const stoppedAt = (progress: Progress) => `The upload stopped at ${amountSent(progress.sent, progress.total)}. Check your signal and try again.`;
export const WAITING = "No signal. Waiting to carry on.";

export function leftWords(seconds: number): string {
  if (seconds < 10) return "A few seconds left";
  if (seconds < 57.5) return `About ${Math.round(seconds / 5) * 5} seconds left`;
  if (seconds < 90 * 60) {
    const minutes = Math.round(seconds / 60);
    return minutes === 1 ? "About a minute left" : `About ${minutes} minutes left`;
  }
  const hours = Math.round(seconds / 3600);
  return `About ${hours} hours left`;
}

/** Takes a new count of bytes sent, and works the time left out again from the last few seconds' rate. */
export function noteSent(progress: Progress, sent: number, now = Date.now()): void {
  progress.sent = sent;
  progress.readings.push([now, sent]);
  while (progress.readings.length > 2 && progress.readings[0]![0] < now - RATE_WINDOW_MS) progress.readings.shift();
  const [from, to] = [progress.readings[0]!, progress.readings[progress.readings.length - 1]!];
  const span = to[0] - from[0];
  if (now - progress.since < RATE_SETTLE_MS || span < 1000 || to[1] <= from[1]) return;
  const rate = (to[1] - from[1]) / (span / 1000);
  progress.left = leftWords((progress.total - sent) / rate);
}

/** The connection dropped (true) or came back (false): the rate starts again from the next reading. */
export function noteWaiting(progress: Progress, waiting: boolean, now = Date.now()): void {
  progress.waiting = waiting;
  progress.readings = [];
  progress.left = null;
  progress.since = now;
}

/** What a document's failed upload says: a dropped connection or a server fault in plain words, else the server's own. */
function uploadError(error: unknown, progress: Progress): string {
  if (error instanceof ApiError && error.status === 507) return FILE_NO_ROOM;
  if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) return stoppedAt(progress);
  if (error instanceof ApiError && error.message.startsWith("Request failed")) return FILE_FAILED;
  return describe(error);
}

/** The documents uploading now, in every strip: the screen stays on while there is one (a-18). */
const uploading = new Set<Photo>();
let screenLock: WakeLockSentinel | null = null;
let askingLock = false;
let watchingVisibility = false;

/** A phone that sleeps mid-upload drops its connection, so the screen is kept on while any document uploads. */
async function keepAwake(): Promise<void> {
  if (!("wakeLock" in navigator)) return;
  if (!watchingVisibility) {
    watchingVisibility = true;
    // The browser lets the lock go whenever the page is hidden; it is asked for again when the page shows.
    document.addEventListener("visibilitychange", () => void keepAwake());
  }
  if (!uploading.size) {
    const held = screenLock;
    screenLock = null;
    await held?.release().catch(() => undefined);
    return;
  }
  if (screenLock || askingLock || document.visibilityState !== "visible") return;
  askingLock = true;
  try {
    const lock = await navigator.wakeLock.request("screen");
    lock.addEventListener("release", () => {
      if (screenLock === lock) screenLock = null;
    });
    screenLock = lock;
    if (!uploading.size) await keepAwake();
  } catch {
    // Refused (low battery, a browser setting): the upload goes on without it.
  } finally {
    askingLock = false;
  }
}

/** The photos and documents to send, in the order they were picked. */
export interface PhotosState {
  photos: Photo[];
  /** Why the last pick left photos out; cleared by the next pick or remove. */
  notice: string | null;
}

/** Each attachment's own number, so a redraw keeps the keyboard on its tile even when two share a file name. */
const tileIds = new WeakMap<Photo, number>();
let tilesMade = 0;

export function emptyPhotos(): PhotosState {
  return { photos: [], notice: null };
}

/** Drops these photos (every one by default) and releases their previews; an upload still going for one is then ignored. */
export function dropPhotos(state: PhotosState, photos: readonly Photo[] = state.photos): void {
  for (const photo of photos) {
    photo.cancel?.();
    if (photo.preview?.startsWith("blob:")) URL.revokeObjectURL(photo.preview);
  }
  state.photos = state.photos.filter((photo) => !photos.includes(photo));
  state.notice = null;
}

export interface PhotosControl {
  button: HTMLButtonElement;
  preview: HTMLElement;
  /** Takes these files as if picked, with `notices` beside the pick's own: a share from another app arrives this way. */
  add(files: File[], notices?: string[]): void;
  /** Drops these photos once they have been sent. */
  drop(photos: readonly Photo[]): void;
  /** Puts attachments already on the server back in the strip, ahead of what is there: a cancelled message's. */
  put(images: readonly string[], files: readonly FileRef[]): void;
  /**
   * Keeps the button off whatever the strip holds, and takes no new file (true), or back to its own limits (false). A
   * put still lands: it uploads nothing, and refused it would lose a message put back.
   */
  lock(on: boolean): void;
}

/**
 * The attach button and its strip of up to MAX_CHAT_IMAGES photos and MAX_CHAT_FILES documents, each with its own
 * remove button; a photo's preview opens full screen. They are uploaded one at a time, in the order picked, so a phone
 * never decodes ten at once. `label` gives the button words beside its clip.
 */
export function photosControl(state: PhotosState, options: { onChange(): void; onSignedOut(): void; label?: string; use?: string }): PhotosControl {
  let locked = false;
  const input = h("input", { class: "attach-input", attrs: { type: "file", accept: ACCEPT, multiple: "", tabindex: "-1", "aria-hidden": "true" } });
  const pickButton = options.label
    ? button([svg(CLIP, "btn-icon"), options.label], () => input.click(), "attach-btn", false, options.use ?? "attach")
    : h(
        "button",
        { class: "icon-btn attach-btn", attrs: { type: "button", "aria-label": "Attach photos or files", "data-use": options.use ?? "attach" }, on: { click: () => input.click() } },
        svg(CLIP, "icon-btn-icon"),
      );
  const strip = h("ul", { class: "attach-strip", attrs: { "aria-label": "Photos and files to send" } });
  const note = h("p", { class: "attach-note", attrs: { role: "status" } });
  const notice = h("p", { class: "attach-note attach-notice", attrs: { role: "status" } });
  // Documents stack in rows under the photos, so none hides off the side of the sideways photo strip.
  const docs = h("ul", { class: "attach-docs", attrs: { "aria-label": "Files to send" } });
  const preview = h("div", { class: "attach-preview attach-photos" }, strip, docs, note, notice);
  let queue = Promise.resolve();

  input.addEventListener("change", () => {
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length) pick(files);
  });

  function update(): void {
    render();
    options.onChange();
  }

  const present = (photo: Photo) => state.photos.includes(photo);
  const count = (docs: boolean) => state.photos.filter((photo) => (photo.doc !== undefined) === docs).length;

  function pick(files: File[], extra: readonly string[] = []): void {
    if (locked) {
      state.notice = [...extra, `Nothing can be attached while your ${agentNoun()} is asleep.`].join(" ");
      update();
      return;
    }
    let photoRoom = Math.max(MAX_CHAT_IMAGES - count(false), 0);
    let fileRoom = Math.max(MAX_CHAT_FILES - count(true), 0);
    let photosLeft = 0;
    let filesLeft = 0;
    const refused = new Set<string>();
    for (const file of files) {
      const sorted = sortPick(file);
      if (sorted.kind === "refused") {
        refused.add(sorted.reason);
        continue;
      }
      const doc = sorted.kind === "file";
      if (doc ? fileRoom === 0 : photoRoom === 0) {
        if (doc) filesLeft += 1;
        else photosLeft += 1;
        continue;
      }
      if (doc) fileRoom -= 1;
      else photoRoom -= 1;
      const photo: Photo = { image: null, preview: null, busy: true, error: null, ...(doc ? { doc: { name: file.name, file: null } } : {}) };
      state.photos.push(photo);
      start(photo, file);
    }
    const notices = [
      ...extra,
      ...refused,
      ...(photosLeft ? [`A message takes up to ${MAX_CHAT_IMAGES} photos, so ${photosLeft === 1 ? "1 was" : `${photosLeft} were`} left out.`] : []),
      ...(filesLeft ? [`A message takes up to ${MAX_CHAT_FILES} files, so ${filesLeft === 1 ? "1 was" : `${filesLeft} were`} left out.`] : []),
    ];
    state.notice = notices.length ? notices.join(" ") : null;
    update();
  }

  function start(photo: Photo, file: File): void {
    const abort = new AbortController();
    // A removed photo leaves the queue at once, even mid-upload, so the photos after it never wait on it.
    const removed = new Promise<void>((resolve) => abort.signal.addEventListener("abort", () => resolve(), { once: true }));
    photo.cancel = () => abort.abort();
    photo.retry = () => {
      photo.error = null;
      photo.busy = true;
      start(photo, file);
      update();
    };
    queue = queue.then(() => Promise.race([load(photo, file, abort.signal), removed]));
  }

  /** Uploads a document with its progress showing, the screen kept on while it goes. */
  async function sendDoc(photo: Photo, file: File, signal: AbortSignal): Promise<void> {
    const progress = newProgress(file.size);
    photo.progress = progress;
    uploading.add(photo);
    void keepAwake();
    render();
    try {
      const { sha256, name } = await uploadResumable(file, {
        signal,
        onProgress(sent) {
          noteSent(progress, sent);
          paint(photo);
        },
        onState(phase, safe) {
          progress.safe = safe;
          noteWaiting(progress, phase === "waiting");
          if (present(photo)) render();
        },
      });
      if (!present(photo)) return;
      photo.doc = { name, file: { sha256, name } };
    } finally {
      uploading.delete(photo);
      void keepAwake();
    }
  }

  /** Whether a photo the browser could not draw can go as a file instead: a HEIC or HEIF, with room for one more file. */
  const asFile = (file: File) => {
    const type = fileTypeOf(file.name);
    return (type === "image/heic" || type === "image/heif") && file.size <= MAX_SEND_BYTES && count(true) < MAX_CHAT_FILES;
  };

  async function load(photo: Photo, file: File, signal: AbortSignal): Promise<void> {
    if (!present(photo)) return;
    try {
      if (photo.doc) return await sendDoc(photo, file, signal);
      const prepared = await prepareImage(file).catch((error: unknown) => {
        if (asFile(file)) return null;
        throw error;
      });
      if (!present(photo)) return;
      if (!prepared) {
        // A HEIC this browser cannot draw (Chrome's) goes as it is, a file a chat can convert.
        photo.doc = { name: file.name, file: null };
        update();
        return await sendDoc(photo, file, signal);
      }
      photo.preview = URL.createObjectURL(prepared);
      update();
      const { image } = await uploadImage(prepared, signal);
      if (!present(photo)) return;
      photo.image = image;
    } catch (error) {
      if (!present(photo)) return;
      if (photo.preview) URL.revokeObjectURL(photo.preview);
      photo.preview = null;
      photo.error = photo.doc && photo.progress ? uploadError(error, photo.progress) : describe(error);
      if (error instanceof ApiError && error.status === 401) options.onSignedOut();
    } finally {
      if (present(photo)) {
        photo.busy = false;
        update();
      }
    }
  }

  function tile(photo: Photo, index: number): HTMLElement {
    if (!tileIds.has(photo)) tileIds.set(photo, ++tilesMade);
    // Photos are numbered among the photos, as their alt text and remove labels always were.
    const number = state.photos.slice(0, index + 1).filter((other) => !other.doc).length;
    const going = photo.doc && photo.busy && photo.progress ? progressPanel(photo) : null;
    const stopped =
      photo.doc && photo.error && photo.retry
        ? h(
            "div",
            { class: "attach-stopped" },
            h("p", { class: "attach-error" }, photo.error),
            button("Try again", () => photo.retry?.(), "primary attach-retry", false, "attach.retry"),
          )
        : null;
    return h(
      "li",
      {
        class: `attach-tile${photo.doc ? " attach-doc" : ""}${going || stopped ? " attach-big" : ""}${photo.error ? " failed" : ""}`,
        attrs: { "data-attach": String(tileIds.get(photo)) },
      },
      photo.doc
        ? fileChip(photo.doc.name)
        : photo.preview
          ? h(
              "button",
              {
                class: "attach-open",
                attrs: { type: "button", "aria-label": `Photo ${number} to send, full screen`, "data-use": "attach.preview" },
                on: { click: () => openPreviews(photo) },
              },
              h("img", { class: "attach-thumb", attrs: { src: photo.preview, alt: `Photo ${number} to send`, decoding: "async" } }),
            )
          : h("span", { class: "attach-wait", attrs: { "aria-hidden": "true" } }, photo.error ? "!" : "…"),
      going,
      stopped,
      h(
        "button",
        {
          class: "attach-remove",
          attrs: { type: "button", "aria-label": photo.doc ? `Remove ${photo.doc.name}` : `Remove photo ${number}`, "data-use": "attach.remove" },
          on: {
            click: () => {
              dropPhotos(state, [photo]);
              update();
            },
          },
        },
        svg(CROSS, "attach-remove-icon"),
      ),
    );
  }

  /** Each uploading document's panel, kept across redraws so a finger already on its Cancel is not lost. */
  const panels = new WeakMap<Photo, { root: HTMLElement; percent: HTMLElement; bar: HTMLElement; fill: HTMLElement; amount: HTMLElement; left: HTMLElement }>();

  function progressPanel(photo: Photo): HTMLElement {
    let panel = panels.get(photo);
    if (!panel) {
      const percent = h("span", { class: "attach-pct" });
      const fill = h("span", { class: "attach-fill" });
      const bar = h("span", { class: "attach-bar", attrs: { role: "progressbar", "aria-label": "Uploaded", "aria-valuemin": "0", "aria-valuemax": "100" } }, fill);
      const amount = h("p", { class: "attach-amount" });
      const left = h("p", { class: "attach-left", attrs: { role: "status" } });
      const cancel = button(
        "Cancel",
        () => {
          dropPhotos(state, [photo]);
          update();
        },
        "attach-cancel",
        false,
        "attach.cancel",
      );
      panel = { root: h("div", { class: "attach-going" }, percent, bar, amount, left, cancel), percent, bar, fill, amount, left };
      panels.set(photo, panel);
    }
    paint(photo);
    return panel.root;
  }

  /** Puts a document's progress on its panel in place: a progress event comes many times a second. */
  function paint(photo: Photo): void {
    const panel = panels.get(photo);
    const progress = photo.progress;
    if (!panel || !progress) return;
    // While waiting, the % and bar show what the server holds, so they agree with "48 MB is safe on the server."
    const done = progress.waiting ? progress.safe : progress.sent;
    const percent = progress.total ? Math.min(100, Math.floor((done / progress.total) * 100)) : 0;
    panel.percent.textContent = `${percent}%`;
    panel.fill.style.width = `${percent}%`;
    panel.bar.setAttribute("aria-valuenow", String(percent));
    panel.root.classList.toggle("waiting", progress.waiting);
    panel.amount.textContent = progress.waiting ? safeWords(progress) : amountSent(progress.sent, progress.total);
    const left = progress.waiting ? WAITING : progress.left;
    panel.left.textContent = left ?? "";
    panel.left.hidden = left === null;
  }

  /** The ready previews full screen, from this photo's; the lightbox reads the local blob, so nothing is fetched. */
  function openPreviews(photo: Photo): void {
    const ready = state.photos.filter((other) => !other.doc && other.preview !== null);
    openImages(
      ready.map((other) => other.preview!),
      Math.max(0, ready.indexOf(photo)),
      "Photo to send",
    );
  }

  function status(): string {
    const total = state.photos.length;
    const docs = count(true);
    const photos = total - docs;
    const busy = state.photos.filter((photo) => photo.busy).length;
    if (busy) {
      if (state.photos.some((photo) => photo.busy && photo.progress?.waiting)) return "Waiting for signal…";
      if (total === 1) return docs ? "Uploading the file…" : "Getting the photo ready…";
      return `Getting ${busy} of ${total} ${docs === 0 ? "photos" : photos === 0 ? "files" : "attachments"} ready…`;
    }
    if (docs === 0) return photos === 1 ? "Photo attached" : `${photos} photos attached`;
    if (photos === 0) return docs === 1 ? "File attached" : `${docs} files attached`;
    return `${photos === 1 ? "1 photo" : `${photos} photos`} and ${docs === 1 ? "1 file" : `${docs} files`} attached`;
  }

  function render(): void {
    pickButton.disabled = locked || (count(false) >= MAX_CHAT_IMAGES && count(true) >= MAX_CHAT_FILES);
    preview.hidden = state.photos.length === 0 && state.notice === null;
    const refocus = [keepFocus(strip), keepFocus(docs)];
    const tiles = state.photos.map((photo, index) => ({ photo, tile: tile(photo, index) }));
    strip.replaceChildren(...tiles.filter((item) => !item.photo.doc).map((item) => item.tile));
    docs.replaceChildren(...tiles.filter((item) => item.photo.doc).map((item) => item.tile));
    strip.hidden = strip.childElementCount === 0;
    docs.hidden = docs.childElementCount === 0;
    for (const put of refocus) put();
    // A document's stopped upload says so on its own tile, beside its Try again.
    const failed = state.photos.find((photo) => photo.error !== null && !(photo.doc && photo.retry));
    const docStopped = state.photos.some((photo) => photo.error !== null);
    note.classList.toggle("error", failed !== undefined);
    note.textContent = failed?.error ?? (state.photos.length && !docStopped ? status() : "");
    note.hidden = note.textContent === "";
    notice.textContent = state.notice ?? "";
    notice.hidden = state.notice === null;
  }

  render();
  return {
    button: pickButton,
    preview: h("div", { class: "attach-wrap" }, input, preview),
    add(files, notices = []) {
      if (files.length || notices.length) pick(files, notices);
    },
    drop(photos) {
      dropPhotos(state, photos);
      update();
    },
    put(images, files) {
      const kept = state.photos;
      // One still in the strip (its send's answer was lost) is not put back twice.
      const have = new Set(kept.flatMap((photo) => [photo.image, photo.doc?.file?.sha256]).filter(Boolean));
      state.photos = [];
      restorePhotos(
        state,
        images.filter((image) => !have.has(image)),
        files.filter((file) => !have.has(file.sha256)),
      );
      state.photos.push(...kept);
      update();
    },
    lock(on) {
      locked = on;
      render();
    },
  };
}

/**
 * A drag that began inside the app (a photo in a bubble or on a card) carries this type: Chrome lists such a drag as
 * Files too, but it is no upload. The mark rides on that drag's own data, so nothing is left over when it ends however
 * it ends.
 */
export const PAGE_DRAG = "application/x-rivet-page-drag";
const marking = new WeakSet<Document>();
/** Marks every drag that starts in `doc`; called before any drag can start (boot, and each drop zone). */
export function markPageDrags(doc: Document = document): void {
  if (marking.has(doc)) return;
  marking.add(doc);
  // Only a drag already listing Files (Chrome's image drag): Safari writes a drag's own data only when the page wrote
  // none, so marking a text or link drag would empty it.
  doc.addEventListener("dragstart", (event) => void (hasFiles(event.dataTransfer) && event.dataTransfer!.setData(PAGE_DRAG, "1")), true);
}

/** Whether a drag lists files at all, an app photo's included. */
function hasFiles(data: DataTransfer | null): boolean {
  return Array.from(data?.types ?? []).includes("Files");
}

/** Whether a drag brings files from outside the page (Finder, the desktop, another app), not text, a link or an app photo. */
export function carriesFiles(data: DataTransfer | null): boolean {
  return hasFiles(data) && !Array.from(data!.types).includes(PAGE_DRAG);
}

/**
 * The files a paste brings when it brings no words: a screenshot or a copied image. A paste that also carries text
 * (cells from a spreadsheet, a copied page) pastes its text as it always did, and attaches nothing.
 */
export function pastedFiles(data: DataTransfer | null): File[] {
  if (!data || Array.from(data.types ?? []).includes("text/plain")) return [];
  return Array.from(data.files ?? []);
}

/**
 * A browser sends dragover to the element under a held drag every 350 ms or so, and on every move: this long without
 * one, the drag has most likely gone (Escape, out of the window, over a node redrawn under the pointer whose dragleave
 * never reached the zone), and the highlight goes out. The next dragover lights it again.
 */
export const DROP_IDLE_MS = 2500;

/**
 * Files dragged anywhere over `zone` light it with `drop-on`, and dropped there go to `take`. While `open()` is false
 * the drop is still caught, so a missed drop never leaves the app for the file, but nothing lights and nothing is taken.
 * Returns what removes it.
 */
export function dropZone(zone: HTMLElement, take: (files: File[]) => void, open: () => boolean = () => true): () => void {
  // dragenter and dragleave fire for every child crossed: the nodes entered and not yet left say when the drag has really
  // left. A node redrawn under the pointer sends its leave nowhere, so one no longer on the page is dropped from them, and
  // the idle timer dims what is left when no dragover comes.
  markPageDrags(zone.ownerDocument);
  const inside = new Set<Node>();
  let idle = 0;
  // Dark until the next dragover; the nodes stand, so crossing a child mid-drag does not flicker it.
  const dim = () => {
    window.clearTimeout(idle);
    zone.classList.remove("drop-on");
  };
  // The drag is over: a drop, here or anywhere.
  const off = () => {
    inside.clear();
    dim();
  };
  const prune = () => inside.forEach((node) => (node.isConnected && zone.contains(node)) || inside.delete(node));
  const lit = () => {
    zone.classList.toggle("drop-on", open());
    window.clearTimeout(idle);
    idle = window.setTimeout(dim, DROP_IDLE_MS);
  };
  const enter = (event: DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    prune();
    if (event.target instanceof Node) inside.add(event.target);
    lit();
  };
  const over = (event: DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer!.dropEffect = open() ? "copy" : "none";
    lit();
  };
  const leave = (event: DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    if (event.target instanceof Node) inside.delete(event.target);
    prune();
    if (!inside.size) off();
  };
  const drop = (event: DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    off();
    const files = Array.from(event.dataTransfer!.files ?? []);
    if (files.length && open()) take(files);
  };
  zone.addEventListener("dragenter", enter);
  zone.addEventListener("dragover", over);
  zone.addEventListener("dragleave", leave);
  zone.addEventListener("drop", drop);
  // A drop anywhere else ends the drag too.
  window.addEventListener("drop", off);
  return () => {
    zone.removeEventListener("dragenter", enter);
    zone.removeEventListener("dragover", over);
    zone.removeEventListener("dragleave", leave);
    zone.removeEventListener("drop", drop);
    window.removeEventListener("drop", off);
    off();
  };
}

/**
 * A file dropped where nothing takes it (the card column beside the chat, the rail) is caught, so the browser never opens
 * it in place of the app. An app photo is caught too: one dragged in from another Rivet window would open in place of
 * this one. A drop zone's own handling runs first and is left alone. Returns what removes it.
 */
export function catchStrayDrops(target: Window = window): () => void {
  markPageDrags(target.document);
  const stray = (event: DragEvent) => {
    if (event.defaultPrevented || !hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.type === "dragover") event.dataTransfer!.dropEffect = "none";
  };
  target.addEventListener("dragover", stray);
  target.addEventListener("drop", stray);
  return () => {
    target.removeEventListener("dragover", stray);
    target.removeEventListener("drop", stray);
  };
}

/** Why these attachments cannot be sent yet, or null. */
export function photosHold(photos: readonly Photo[]): string | null {
  const docs = photos.filter((photo) => photo.doc).length;
  if (photos.some((photo) => photo.busy)) {
    if (photos.length === 1) return docs ? "The file is still uploading." : "The photo is still getting ready.";
    return docs ? "The attachments are still getting ready." : "The photos are still getting ready.";
  }
  const failed = photos.find((photo) => photo.error);
  return failed ? (failed.doc ? FILE_FAILED : PHOTO_FAILED) : null;
}

/** What these attachments send, once photosHold passes: each photo's sha256 and each document's ref, in order, none twice. */
export function photosPayload(photos: readonly Photo[]): { images: string[]; files: FileRef[] } {
  const images = [...new Set(photos.filter((photo) => !photo.doc).map((photo) => photo.image!))];
  const files = photos
    .filter((photo) => photo.doc)
    .map((photo) => photo.doc!.file!)
    .filter((file, index, all) => all.findIndex((other) => other.sha256 === file.sha256) === index);
  return { images, files };
}

/** Attachments already on the server, shown as they were picked: an answer put back after the app closed. */
export function restorePhotos(state: PhotosState, images: readonly string[], files: readonly FileRef[] = []): void {
  dropPhotos(state);
  state.photos = [
    ...images.map((image): Photo => ({ image, preview: mediaSrc(image), busy: false, error: null })),
    ...files.map((file): Photo => ({ image: null, preview: null, busy: false, error: null, doc: { name: file.name, file } })),
  ];
}

/** Where the app reads an attachment the server stores. */
export function mediaSrc(sha: string): string {
  return `/media/${encodeURIComponent(sha)}`;
}

/** A sent photo that opens full screen, with the other photos sent beside it a swipe away. */
export function imageButton(srcs: string[], index: number, img: HTMLImageElement): HTMLElement {
  return h(
    "button",
    {
      class: "chat-image-open",
      attrs: { type: "button", "aria-label": srcs.length > 1 ? `Photo ${index + 1} of ${srcs.length}, full screen` : "Photo, full screen", "data-use": "chat.msg.image" },
      on: { click: () => openImages(srcs, index, "Photo") },
    },
    img,
  );
}

/**
 * A sent document. One the app can show (PDF, Markdown, text, JSON) opens in its viewer; any other, or a click
 * that asks for a new tab, follows the link, which downloads it or opens it in the browser.
 */
export function fileLink(file: ChatFile, share: () => boolean = () => true): HTMLElement {
  const href = `${mediaSrc(file.sha256)}?name=${encodeURIComponent(file.name)}`;
  const type = fileTypeOf(file.name);
  const sized = typeof file.bytes === "number" && file.bytes > 0 ? file.bytes : undefined;
  const link = h("a", { class: "chat-file", attrs: { href, target: "_blank", rel: "noopener", "data-use": "chat.msg.file" } }, fileChip(file.name, sized));
  // The viewer reads a document whole into the phone's memory, so one known to be over VIEWER_MAX_BYTES follows its
  // link instead. A chat line's own file carries no size: fetchDocument refuses to read that one past the same cap,
  // and the viewer says it is too big to open here.
  if (type && previewKind(type) && (sized ?? 0) <= VIEWER_MAX_BYTES) {
    link.addEventListener("click", (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      openDocument(file.name, type, () => fetchDocument(href, file.name, type, undefined, VIEWER_MAX_BYTES), share);
    });
  }
  return link;
}

/**
 * What went, or goes, with a card answer: its photos as tiles that open full screen, its documents as links that open
 * in the viewer. `srcs` are the photos' URLs, a local preview's included.
 */
export function attachedList(srcs: readonly string[], files: readonly (FileRef | string)[], alt: string): HTMLElement | null {
  if (!srcs.length && !files.length) return null;
  return h(
    "div",
    { class: "sent-attach" },
    srcs.length
      ? h(
          "div",
          { class: "chat-images" },
          ...srcs.map((src, index) =>
            imageButton([...srcs], index, h("img", { class: "chat-image-tile", attrs: { src, alt: srcs.length > 1 ? `${alt}, ${index + 1} of ${srcs.length}` : alt, loading: "lazy", decoding: "async" } })),
          ),
        )
      : null,
    files.length
      ? h("ul", { class: "chat-files" }, ...files.map((file) => h("li", {}, typeof file === "string" ? h("span", { class: "chat-file" }, fileChip(file)) : fileLink(file))))
      : null,
  );
}
