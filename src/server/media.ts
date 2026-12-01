import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
} from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream";

import { attachmentName, FILE_TYPES, fileTypeOf, isAvType, isBigType, MAX_SEND_BYTES, pdfFileName, type FileRef, type FileType } from "../shared/board.js";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_MEDIA_BYTES, MEDIA_SHA_PATTERN, MEDIA_TYPES, type MediaType } from "../shared/command.js";
import { MAX_OPEN_UPLOADS, UPLOAD_EXPIRY_MS, UPLOAD_PIECE_BYTES, type UploadedFile, type UploadStart, type UploadState } from "../shared/uploads.js";
import type { CommandStore, Upload } from "./commandstore.js";
import { HttpError, json } from "./httputil.js";
import { redactorChanges, TEXT_DOCUMENT_MAX, TEXT_DOCUMENT_TOO_BIG, textDocumentRefusal } from "./redact.js";

/**
 * 17 GB of the 30 GB volume. Past it, eviction keeps the board's files and recent uploads (below), then drops files
 * the Media tab does not record, least recently used first, and only then Media's photos and videos, oldest sent first.
 */
export const MEDIA_CAP_BYTES = 17 * 1024 * 1024 * 1024;
/**
 * A file uploaded (or re-uploaded, or served) this recently is never evicted, so a batch
 * push-board upload cannot evict its own earlier files before the board PUT names them.
 */
export const MEDIA_GRACE_MS = 15 * 60 * 1000;
/** A file stored this recently is never evicted either: one the owner attached may wait unsent, or for the Mac to fetch it. */
export const MEDIA_KEEP_NEW_MS = 24 * 60 * 60 * 1000;
const NO_ROOM = "no room for media: the board's own clips, the last day's uploads and the open uploads fill the store";

const IMAGE_TOO_BIG = "The image is over 8 MB. Pick a smaller one or take a screenshot of it.";
const FILE_TOO_BIG = "The file is over 2 GB. Send a smaller one.";
const AV_TOO_BIG = "The video or sound file is over 2 GB. Send a shorter one.";
/** How often open uploads are checked for UPLOAD_EXPIRY_MS. */
export const UPLOAD_SWEEP_MS = 60 * 60 * 1000;
const TEXT_IN_PIECES = "Text files and emails are small, so they are sent whole, not in pieces.";
const UPLOADS_OPEN = "Other big files are still uploading. Send this one when one of them is done; one that has stopped gives way after 15 minutes.";
const PIECE_TOO_BIG = `A piece is over ${UPLOAD_PIECE_BYTES / (1024 * 1024)} MB.`;
const PIECE_PAST_END = "The piece runs past the end of the file.";
/**
 * How long a body may take to arrive. A file the owner sends in one body gets the hour the server allows any request
 * (SEND_TIMEOUT_MS); a photo, a card's media and each piece of a resumable upload, small, keep twenty minutes.
 */
export const SEND_TIMEOUT_MS = 60 * 60 * 1000;
export const BODY_TIMEOUT_MS = 20 * 60 * 1000;
/** An upload that sends no bytes for this long has stopped (a phone that left its network): it is cut, and gives back its slot. */
export const UPLOAD_IDLE_MS = 2 * 60 * 1000;
const AV_BUSY = "Another big file is still uploading. Send this one when it's done.";
/** Token-sent text documents read at once: each holds up to TEXT_DOCUMENT_MAX of text in memory until it ends. */
export const MAX_TEXT_UPLOADS = 4;
const TEXT_BUSY = "Other text files are still uploading. Send this one when they're done.";
/**
 * Big uploads at once (a BIG_TYPES file, or any file over MAX_MEDIA_BYTES or of no stated length): the app sends
 * one at a time, and each may hold MAX_SEND_BYTES of disk while it streams.
 */
export const MAX_AV_UPLOADS = 2;
const KINDS = "photos, videos, music, PDFs, text files, Office documents, emails, ZIPs or GLB models";
const FILE_REFUSED = `That file type can't be sent. Attach ${KINDS}.`;
const FILE_MISLABELLED = `That file isn't what its name says it is. Attach ${KINDS}.`;
const EMAIL_IS_OTHER = "That email was already sent as another kind of file. Send that file again instead.";

/** Documents served as plain text, whatever they are, so nothing uploaded is ever rendered as a page. */
const TEXT_TYPES: readonly FileType[] = ["text/plain", "text/markdown", "text/csv", "application/json"];
/** What the board token may store only as the redactor would leave it: the text documents, and an email, which is text too. */
const CHECKED_TYPES: readonly string[] = [...TEXT_TYPES, "message/rfc822"];
/** Office documents: downloaded, never shown inline. */
const OFFICE_TYPES: readonly FileType[] = [
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
];
/** Files only ever downloaded: a browser shows none of them, and an email's HTML is never rendered. */
const DOWNLOAD_TYPES: readonly FileType[] = [...OFFICE_TYPES, "application/zip", "model/gltf-binary", "message/rfc822", "application/vnd.ms-outlook"];
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
/** The first box of an MP4, M4A or QuickTime file; an older .mov may open on its movie or data box. */
const MP4_BOXES = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip"]);
/**
 * The major brands of a HEIC or HEIF photo's ftyp box (ISO/IEC 23008-12, editions 1 to 3), a phone
 * camera's among them. Only the first 16 bytes are kept, so the compatible brands after the major one go unread.
 */
const HEIF_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "msf1", "mif2", "mif3"]);

const isFileType = (type: string): type is FileType => (FILE_TYPES as readonly string[]).includes(type);

/**
 * The type a document sent as `type` keeps when its bytes are already stored as `stored`. The same bytes under another
 * document type (a .txt sent again as .md) keep their first type; an email is only ever downloaded, so one whose bytes
 * are already here as anything else (text, an MP3 opening on an "ID3:" header) is refused rather than shown as that.
 */
function storedAs(type: FileType, stored: string): FileType {
  if (!isFileType(stored)) throw new HttpError(415, FILE_REFUSED);
  if (type === "message/rfc822" && stored !== type) throw new HttpError(409, EMAIL_IS_OTHER);
  return stored;
}

const stateOf = (upload: Upload): UploadState => ({ id: upload.id, offset: upload.offset, size: upload.size });

/** A file's sha256, first 16 bytes and length, read as a stream. */
async function hashFile(path: string): Promise<{ sha: string; head: Buffer; size: number }> {
  const hash = createHash("sha256");
  let head = Buffer.alloc(0);
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    const buffer = chunk as Buffer;
    if (head.length < 16) head = Buffer.concat([head, buffer.subarray(0, 16 - head.length)]);
    hash.update(buffer);
    size += buffer.length;
  }
  return { sha: hash.digest("hex"), head, size };
}

/**
 * The documents a chat message or reply names, each still stored and named again for its stored type, so a name
 * the phone sends can never give a document another type's extension.
 */
export function storedFiles(files: readonly FileRef[], typeOf: (sha: string) => FileType | null): FileRef[] {
  return files.map((file) => {
    const type = typeOf(file.sha256);
    if (!type) throw new HttpError(400, "that file is no longer on the server; attach it again");
    return { sha256: file.sha256, name: attachmentName(file.name, type) };
  });
}

/** Two requests name the same documents, in the same order, whatever their names. */
export function sameFiles(a: readonly FileRef[] | undefined, b: readonly FileRef[] | undefined): boolean {
  return JSON.stringify(a?.map((file) => file.sha256)) === JSON.stringify(b?.map((file) => file.sha256));
}

/** Whether a document's first bytes are what its type must start with; text is checked whole, as it streams. */
export function sniffFile(type: FileType, head: Buffer): boolean {
  if (type === "application/pdf") return head.toString("latin1", 0, 5) === "%PDF-";
  if (TEXT_TYPES.includes(type)) return true;
  if (type === "video/mp4" || type === "video/quicktime" || type === "audio/mp4") return MP4_BOXES.has(head.toString("latin1", 4, 8));
  if (type === "video/webm") return head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3;
  if (type === "audio/wav") return head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WAVE";
  // MP3 and AAC: an ID3 tag, or straight into a frame (MPEG audio's sync bits; ADTS's, layer 0).
  if (type === "audio/mpeg" || type === "audio/aac") {
    if (head.toString("latin1", 0, 3) === "ID3") return true;
    return head.length >= 2 && head[0] === 0xff && (head[1]! & (type === "audio/aac" ? 0xf6 : 0xe0)) === (type === "audio/aac" ? 0xf0 : 0xe0);
  }
  if (type === "audio/ogg") return head.toString("latin1", 0, 4) === "OggS";
  if (type === "audio/flac") return head.toString("latin1", 0, 4) === "fLaC";
  if (type === "image/heic" || type === "image/heif") return head.toString("latin1", 4, 8) === "ftyp" && HEIF_BRANDS.has(head.toString("latin1", 8, 12));
  if (type === "image/gif") return /^GIF8[79]a$/.test(head.toString("latin1", 0, 6));
  // A GLB is glTF 2.0's binary form: its magic, then version 2.
  if (type === "model/gltf-binary") return head.length >= 8 && head.toString("latin1", 0, 4) === "glTF" && head.readUInt32LE(4) === 2;
  // An .eml opens on a header field ("Received:", "From:"), or an mbox "From " line; an .msg is OLE, as below.
  if (type === "message/rfc822") return head.length >= 16 && /^(?:[A-Za-z][A-Za-z0-9_.-]*(?::|$)|From )/.test(head.toString("latin1"));
  // A ZIP is stored and handed over as it is, never unpacked here.
  if (type === "application/zip" || type.startsWith("application/vnd.openxmlformats")) return head.subarray(0, 4).equals(ZIP_MAGIC);
  return head.subarray(0, 8).equals(OLE_MAGIC);
}

/**
 * Refuses, chunk by chunk, a text document that is not UTF-8 or holds a NUL byte; `end` checks the last character is
 * whole. With `keep`, it returns the text read (the caller bounds its size); without, an empty string.
 */
function textInspector(keep = false): { chunk(buffer: Buffer): void; end(): string } {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  const refuse = (): never => {
    throw new HttpError(415, "That text file isn't plain UTF-8 text. Save it as UTF-8 text, or attach it as a PDF.");
  };
  return {
    chunk(buffer) {
      if (buffer.includes(0)) refuse();
      try {
        const read = decoder.decode(buffer, { stream: true });
        if (keep) text += read;
      } catch {
        refuse();
      }
    },
    end() {
      try {
        const read = decoder.decode();
        if (keep) text += read;
      } catch {
        refuse();
      }
      return text;
    },
  };
}

/** The first bytes each allowed type must start with, so a mislabelled upload is refused. */
export function sniffMedia(head: Buffer): MediaType | null {
  // An .m4a says so in its major brand; any other MP4 is video, sound or not.
  if (head.length >= 12 && head.toString("latin1", 4, 8) === "ftyp") return head.toString("latin1", 8, 11) === "M4A" ? "audio/mp4" : "video/mp4";
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return "video/webm";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.length >= 3 && head.toString("latin1", 0, 3) === "ID3") return "audio/mpeg";
  if (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0) return "audio/mpeg";
  if (head.length >= 5 && head.toString("latin1", 0, 5) === "%PDF-") return "application/pdf";
  return null;
}

/**
 * Content-Disposition for a document, its name re-sanitised so nothing a card or a link says can break out of the
 * header: PDFs, text, video, sound and pictures inline; Office documents, emails, ZIPs and 3D models as a download. A PDF keeps
 * a card's "document.pdf" default.
 */
export function fileDisposition(name: string, type: FileType): string {
  const safe = type === "application/pdf" ? pdfFileName(name) : attachmentName(name, type);
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${DOWNLOAD_TYPES.includes(type) ? "attachment" : "inline"}; filename="${safe}"; filename*=UTF-8''${encoded}`;
}

/** Content-Disposition for a PDF, its name re-sanitised so nothing a card says can break out of the header. */
export function pdfDisposition(name: string): string {
  return fileDisposition(name, "application/pdf");
}

/**
 * One `bytes=` range against a file of `size` bytes: null to send the whole
 * file (no header, or several ranges), "unsatisfiable" for a 416.
 */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return header.includes(",") || !header.trim().startsWith("bytes=") ? null : "unsatisfiable";
  const [, from, to] = match as unknown as [string, string, string];
  if (from === "" && to === "") return "unsatisfiable";
  if (from === "") {
    const suffix = Number(to);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(from);
  if (start >= size) return "unsatisfiable";
  const end = to === "" ? size - 1 : Math.min(Number(to), size - 1);
  if (end < start) return "unsatisfiable";
  return { start, end };
}

export class MediaStore {
  private readonly dir: string;
  private avUploads = 0;
  private textUploads = 0;
  /** Resumable uploads a request is writing, hashing or dropping now: `cut` stops it, `done` settles once it has unwound. */
  private readonly writing = new Map<string, { cut(): void; done: Promise<void> }>();

  constructor(
    dataDir: string,
    private readonly store: CommandStore,
    private readonly inUse: () => Set<string>,
    private readonly capBytes = MEDIA_CAP_BYTES,
    private readonly now: () => number = Date.now,
    private readonly sendCapBytes = MAX_SEND_BYTES,
    private readonly idleMs = UPLOAD_IDLE_MS,
  ) {
    this.dir = join(dataDir, "media");
    mkdirSync(this.dir, { recursive: true });
  }

  private file(sha: string): string {
    if (!MEDIA_SHA_PATTERN.test(sha)) throw new HttpError(404, "no such media");
    return join(this.dir, sha);
  }

  private part(id: string): string {
    return join(this.dir, `.part-${id}`);
  }

  /**
   * A file eviction must keep: one the board still shows, one used within MEDIA_GRACE_MS, or one stored within
   * MEDIA_KEEP_NEW_MS, or sent again within it (a re-sent file waits for the Mac's fetch as a new one does). Part files
   * are no media rows, so eviction never sees them.
   */
  private held(used: Set<string>): (item: { sha: string; lastUsed: number; keptAt: number }) => boolean {
    const now = this.now();
    return (item) => used.has(item.sha) || item.lastUsed >= now - MEDIA_GRACE_MS || item.keptAt >= now - MEDIA_KEEP_NEW_MS;
  }

  /** Whether an upload has been written within MEDIA_GRACE_MS: one going now, or waiting out a short loss of signal. */
  private live(upload: Upload): boolean {
    return this.writing.has(upload.id) || upload.updatedAt >= this.now() - MEDIA_GRACE_MS;
  }

  /**
   * Bytes an upload may use: the cap less what eviction must keep and every open upload but `except` — a live one's whole
   * size, as it is kept new once it finishes, and an idle one's bytes on disk only, so an upload left when the app closed
   * does not hold a day's room. An idle one going on again checks its room first (appendUpload).
   */
  private room(except?: string): number {
    const held = this.held(this.inUse());
    let pinned = 0;
    for (const item of this.store.mediaByAge()) if (held(item)) pinned += item.size;
    for (const upload of this.store.uploads()) if (upload.id !== except) pinned += this.live(upload) ? upload.size : upload.offset;
    return this.capBytes - pinned;
  }

  /**
   * Streams the body to disk, checking its size, type and hash before it is kept. A card's documents beyond PDFs
   * (text, Office) are checked as uploadFile checks your. A text document is named by its digest, so it is never
   * stored redacted: one the redactor would change is refused, as is one over TEXT_DOCUMENT_MAX, and so is one
   * already stored, which may predate the check or be your own. An email is checked as text. The redactor cannot read
   * a PDF, an Office document, a ZIP or a 3D model.
   */
  async upload(request: IncomingMessage, response: ServerResponse, sha: string): Promise<void> {
    const target = this.file(sha);
    const declaredType = String(request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    const document = isFileType(declaredType) && !(MEDIA_TYPES as readonly string[]).includes(declaredType) ? declaredType : null;
    if (!document && !(MEDIA_TYPES as readonly string[]).includes(declaredType)) {
      throw new HttpError(415, "media must be mp4, webm, jpeg, png, mp3, m4a, pdf, or a text or Office document");
    }
    const text = document && CHECKED_TYPES.includes(document) ? textInspector(true) : null;
    const declared = Number(request.headers["content-length"] ?? 0);
    if (declared > MAX_MEDIA_BYTES) throw new HttpError(413, "media is over 25 MB");
    if (text && declared > TEXT_DOCUMENT_MAX) throw new HttpError(413, TEXT_DOCUMENT_TOO_BIG);
    const held = this.store.getMedia(sha);
    if (held) {
      request.resume();
      if (CHECKED_TYPES.includes(held.type)) {
        if (held.size > TEXT_DOCUMENT_MAX) throw new HttpError(413, TEXT_DOCUMENT_TOO_BIG);
        const stored = textInspector(true);
        stored.chunk(readFileSync(target));
        const read = stored.end();
        if (redactorChanges(read)) throw new HttpError(422, textDocumentRefusal(read));
      }
      // Sent again for a new card: held a day from now, as a new file is.
      this.store.keepMedia(sha, this.now());
      json(response, 200, { sha256: sha, type: this.store.getMedia(sha)!.type, existed: true });
      return;
    }
    if (declared > this.room()) throw new HttpError(507, NO_ROOM);
    if (text && this.textUploads >= MAX_TEXT_UPLOADS) {
      // The body is left unread, so the connection cannot be reused.
      response.setHeader("connection", "close");
      throw new HttpError(429, TEXT_BUSY);
    }
    if (text) this.textUploads += 1;
    try {
      await this.receiveUpload(request, response, sha, target, declaredType, document, text);
    } finally {
      if (text) this.textUploads -= 1;
    }
  }

  private async receiveUpload(
    request: IncomingMessage,
    response: ServerResponse,
    sha: string,
    target: string,
    declaredType: string,
    document: FileType | null,
    text: ReturnType<typeof textInspector> | null,
  ): Promise<void> {
    const { size } = await this.receive(
      request,
      text ? TEXT_DOCUMENT_MAX : MAX_MEDIA_BYTES,
      text ? TEXT_DOCUMENT_TOO_BIG : "media is over 25 MB",
      (body) => {
        if (body.size === 0) throw new HttpError(400, "empty media");
        const read = text?.end();
        if (document ? !sniffFile(document, body.head) : sniffMedia(body.head) !== declaredType) throw new HttpError(415, "the file is not the type it claims");
        if (body.sha !== sha) throw new HttpError(400, "sha256 does not match the body");
        if (read !== undefined && redactorChanges(read)) throw new HttpError(422, textDocumentRefusal(read));
        if (body.size > this.room()) throw new HttpError(507, NO_ROOM);
        return target;
      },
      text ? (chunk) => text.chunk(chunk) : undefined,
    );
    this.store.putMedia(sha, document ?? (declaredType as MediaType), size, this.now());
    this.evict(sha);
    json(response, 201, { sha256: sha, type: declaredType, size });
  }

  /**
   * An image you attach. Its type comes from its first bytes only, and its
   * name is the sha256 computed here, so nothing the phone names reaches the disk.
   * Room is checked only once the hash shows the image is new: a retry of one
   * already stored is taken however full the store is.
   */
  async uploadImage(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const declared = Number(request.headers["content-length"] ?? 0);
    if (declared > MAX_IMAGE_BYTES) throw new HttpError(413, IMAGE_TOO_BIG);
    let type: MediaType | null = null;
    let existed = false;
    const { sha, size } = await this.receive(request, MAX_IMAGE_BYTES, IMAGE_TOO_BIG, (body) => {
      if (body.size === 0) throw new HttpError(400, "the image is empty");
      type = sniffMedia(body.head);
      if (!type || !(IMAGE_TYPES as readonly MediaType[]).includes(type)) throw new HttpError(415, "that file is not a JPEG or PNG image");
      if (this.store.getMedia(body.sha)) {
        existed = true;
        return null;
      }
      if (body.size > this.room()) throw new HttpError(507, "no room for images: the board's own clips fill the store");
      return this.file(body.sha);
    });
    if (existed) this.store.keepMedia(sha, this.now());
    else {
      this.store.putMedia(sha, type!, size, this.now());
      this.evict(sha);
    }
    json(response, existed ? 200 : 201, { image: sha, type, size });
  }

  /**
   * A document you attach. Its type comes from its name's extension, and its
   * content must be that type (see sniffFile; text is checked whole); the phone's
   * content-type is never read. Its name is re-derived here, and the disk name is
   * the sha256, as for an image. Room is checked as uploadImage does.
   */
  async uploadFile(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const header = request.headers["x-file-name"];
    if (typeof header !== "string" || header === "") throw new HttpError(400, "the file has no name");
    let raw: string;
    try {
      raw = decodeURIComponent(header);
    } catch {
      throw new HttpError(400, "the file's name is garbled");
    }
    const type = fileTypeOf(raw);
    if (!type) throw new HttpError(415, FILE_REFUSED);
    const [maxBytes, tooBig] = [this.sendCapBytes, isAvType(type) ? AV_TOO_BIG : FILE_TOO_BIG];
    const length = request.headers["content-length"];
    const declared = Number(length ?? 0);
    if (declared > maxBytes) throw new HttpError(413, tooBig);
    // A file that says it is bigger than the room left is refused before it is streamed, not an hour later.
    if (declared > this.room()) throw new HttpError(507, NO_ROOM);
    // Any type may now be big: one that says it is small (and is held to that by the HTTP parser) is not counted.
    const av = isBigType(type) || length === undefined || declared > MAX_MEDIA_BYTES;
    if (av && this.avUploads >= MAX_AV_UPLOADS) {
      // The body is left unread, so the connection cannot be reused.
      response.setHeader("connection", "close");
      throw new HttpError(429, AV_BUSY);
    }
    if (av) this.avUploads += 1;
    try {
      await this.receiveFile(request, response, raw, type, maxBytes, tooBig);
    } finally {
      if (av) this.avUploads -= 1;
    }
  }

  private async receiveFile(request: IncomingMessage, response: ServerResponse, raw: string, type: FileType, maxBytes: number, tooBig: string): Promise<void> {
    const text = TEXT_TYPES.includes(type) ? textInspector() : null;
    let stored: FileType = type;
    let existed = false;
    const { sha, size } = await this.receive(
      request,
      maxBytes,
      tooBig,
      (body) => {
        if (body.size === 0) throw new HttpError(400, "the file is empty");
        text?.end();
        if (!sniffFile(type, body.head)) throw new HttpError(415, FILE_MISLABELLED);
        const meta = this.store.getMedia(body.sha);
        if (meta) {
          stored = storedAs(type, meta.type);
          existed = true;
          return null;
        }
        if (body.size > this.room()) throw new HttpError(507, "no room for files: the board's own clips fill the store");
        return this.file(body.sha);
      },
      text ? (chunk) => text.chunk(chunk) : undefined,
      SEND_TIMEOUT_MS,
    );
    if (existed) this.store.keepMedia(sha, this.now());
    else {
      this.store.putMedia(sha, type, size, this.now());
      this.evict(sha);
    }
    json(response, existed ? 200 : 201, { sha256: sha, name: attachmentName(raw, stored), type: stored, size });
  }

  /**
   * Streams the body to a temp file, at most `maxBytes`, then asks `keep` for the
   * path to keep it at (null drops it). The temp file never outlives the call.
   * `inspect` sees every chunk as it arrives and throws to refuse the body.
   */
  private async receive(
    request: IncomingMessage,
    maxBytes: number,
    tooBig: string,
    keep: (body: { head: Buffer; size: number; sha: string }) => string | null,
    inspect?: (chunk: Buffer) => void,
    timeoutMs = BODY_TIMEOUT_MS,
  ): Promise<{ size: number; sha: string }> {
    return this.watched(request, timeoutMs, (seen) => this.receiveBody(request, maxBytes, tooBig, keep, seen), inspect);
  }

  /** Runs `read` on the request's body, cutting it at `timeoutMs` or after idleMs without a byte; `read` calls `seen` per chunk. */
  private async watched<T>(request: IncomingMessage, timeoutMs: number, read: (seen: (chunk: Buffer) => void) => Promise<T>, inspect?: (chunk: Buffer) => void): Promise<T> {
    // The server's own request timeout is the longest any route may take (SEND_TIMEOUT_MS); a body still arriving
    // after this route's share is cut the same way, by closing the connection.
    const late = setTimeout(() => request.destroy(new HttpError(408, "the upload took too long")), timeoutMs);
    late.unref();
    // No bytes for idleMs: the sender has gone, and its slot must not wait out the whole deadline for it.
    let heard = Date.now();
    const idle = setInterval(() => {
      if (Date.now() - heard >= this.idleMs) request.destroy(new HttpError(408, "the upload stopped"));
    }, Math.max(10, Math.min(this.idleMs / 4, 15_000)));
    idle.unref();
    const seen = (chunk: Buffer) => {
      heard = Date.now();
      inspect?.(chunk);
    };
    try {
      return await read(seen);
    } finally {
      clearTimeout(late);
      clearInterval(idle);
    }
  }

  private async receiveBody(
    request: IncomingMessage,
    maxBytes: number,
    tooBig: string,
    keep: (body: { head: Buffer; size: number; sha: string }) => string | null,
    inspect?: (chunk: Buffer) => void,
  ): Promise<{ size: number; sha: string }> {
    const temp = join(this.dir, `.upload-${randomBytes(8).toString("hex")}`);
    const hash = createHash("sha256");
    const out = createWriteStream(temp, { flags: "wx", mode: 0o600 });
    // A write error (ENOSPC, EACCES…) can come between awaits; keep it for the loop.
    let writeError: Error | null = null;
    out.on("error", (error) => {
      writeError ??= error;
    });
    const drained = () =>
      new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          out.off("error", onError);
          resolve();
        };
        const onError = (error: Error) => {
          out.off("drain", onDrain);
          reject(error);
        };
        out.once("drain", onDrain);
        out.once("error", onError);
      });
    let size = 0;
    let head = Buffer.alloc(0);
    try {
      // Keep the socket alive on refusal so the HTTP handler can send the error.
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        if (writeError) throw writeError;
        const buffer = chunk as Buffer;
        size += buffer.length;
        if (size > maxBytes) throw new HttpError(413, tooBig);
        if (head.length < 16) head = Buffer.concat([head, buffer.subarray(0, 16 - head.length)]);
        inspect?.(buffer);
        hash.update(buffer);
        if (!out.write(buffer)) await drained();
      }
      if (writeError) throw writeError;
      await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
      if (writeError) throw writeError;
      const sha = hash.digest("hex");
      const target = keep({ head, size, sha });
      if (target) renameSync(temp, target);
      else rmSync(temp, { force: true });
      return { size, sha };
    } catch (error) {
      request.pause();
      // Opening is asynchronous: wait for close before unlinking, even when the
      // first chunk is refused before the temp file has finished opening.
      if (!out.closed) await new Promise<void>((resolve) => {
        out.once("close", resolve);
        out.destroy();
      });
      rmSync(temp, { force: true });
      if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw new HttpError(507, "the media volume is full");
      throw error;
    }
  }

  /**
   * Opens a resumable upload of a file the owner attaches, typed by its name as uploadFile types it, or answers 200 with
   * this session's open upload of the same file so it resumes. Room for its whole size is held until it ends.
   */
  openUpload(response: ServerResponse, session: string, start: UploadStart): void {
    const type = fileTypeOf(start.name);
    if (!type) throw new HttpError(415, FILE_REFUSED);
    if (CHECKED_TYPES.includes(type)) throw new HttpError(415, TEXT_IN_PIECES);
    if (start.size > this.sendCapBytes) throw new HttpError(413, isAvType(type) ? AV_TOO_BIG : FILE_TOO_BIG);
    this.sweepUploads();
    const open = this.store.uploads().filter((upload) => upload.session === session);
    const same = open.find((upload) => upload.name === start.name && upload.size === start.size && upload.lastModified === start.lastModified);
    if (same) {
      json(response, 200, stateOf(same));
      return;
    }
    // An upload left open when the app closed would hold the session's place until it expired, so the oldest idle one
    // gives way; one written within MEDIA_GRACE_MS may only be waiting for its signal, and keeps its place.
    const stale = open.length >= MAX_OPEN_UPLOADS ? open.find((upload) => !this.live(upload)) : undefined;
    if (open.length >= MAX_OPEN_UPLOADS && !stale) throw new HttpError(429, UPLOADS_OPEN);
    if (start.size > this.room(stale?.id)) throw new HttpError(507, NO_ROOM);
    if (stale) this.dropUpload(stale.id);
    const upload: Upload = { id: randomBytes(16).toString("hex"), session, ...start, offset: 0, type, updatedAt: this.now() };
    try {
      closeSync(openSync(this.part(upload.id), "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw new HttpError(507, "the media volume is full");
      throw error;
    }
    this.store.addUpload(upload);
    json(response, 201, stateOf(upload));
  }

  uploadState(response: ServerResponse, session: string, id: string): void {
    json(response, 200, stateOf(this.ownUpload(session, id)));
  }

  /**
   * Writes the next piece at the offset its `upload-offset` header names, which must be the stored one. The offset moves
   * only once the whole piece is on disk; a piece cut short is cut from the part file. A newer piece for the same upload
   * (a phone back on its network) cuts one still arriving.
   */
  async appendUpload(request: IncomingMessage, response: ServerResponse, session: string, id: string): Promise<void> {
    const header = request.headers["upload-offset"];
    if (typeof header !== "string" || !/^\d{1,16}$/.test(header)) throw new HttpError(400, "the piece has no upload-offset");
    this.ownUpload(session, id);
    for (let busy = this.writing.get(id); busy; busy = this.writing.get(id)) {
      busy.cut();
      await busy.done;
    }
    const upload = this.ownUpload(session, id);
    if (Number(header) !== upload.offset) {
      json(response, 409, stateOf(upload), request.complete ? {} : { connection: "close" });
      return;
    }
    const left = upload.size - upload.offset;
    const [maxBytes, tooBig] = left < UPLOAD_PIECE_BYTES ? [left, PIECE_PAST_END] : [UPLOAD_PIECE_BYTES, PIECE_TOO_BIG];
    if (Number(request.headers["content-length"] ?? 0) > maxBytes) throw new HttpError(413, tooBig);
    // An idle upload held room for its bytes on disk only (room()); going on again, it needs its whole size. The piece
    // is read and dropped first: a connection closed under a phone still sending reads as no signal, not as no room.
    if (!this.live(upload) && upload.size > this.room(id)) {
      await this.discard(request, maxBytes);
      throw new HttpError(507, NO_ROOM);
    }
    await this.holding(id, () => request.destroy(new HttpError(409, "a newer piece replaced this one")), async () => {
      const { size, head } = await this.watched(request, BODY_TIMEOUT_MS, (seen) => this.receivePiece(request, this.part(id), upload.offset, maxBytes, tooBig, seen));
      if (size === 0) throw new HttpError(400, "the piece is empty");
      if (upload.offset === 0 && !sniffFile(upload.type, head)) {
        this.dropUpload(id);
        throw new HttpError(415, FILE_MISLABELLED);
      }
      this.store.setUploadOffset(id, upload.offset + size, this.now());
      json(response, 200, { id, offset: upload.offset + size, size: upload.size } satisfies UploadState);
    });
  }

  /**
   * Keeps a whole upload as uploadFile keeps a file, answering as it does: its bytes hashed and sniffed again, then
   * stored under their sha256, or the stored copy's name and type when they are already here.
   */
  async finishUpload(response: ServerResponse, session: string, id: string): Promise<void> {
    // A finish tried again (its answer lost, or its deadline passed while a big file hashed) waits for the one still
    // running, then answers as it did, so the phone never sends a stored file again.
    // Its answer is kept in the store, so this holds across a restart too.
    for (let busy = this.writing.get(id); busy; busy = this.writing.get(id)) await busy.done;
    const done = this.store.uploadAnswer(id);
    if (done?.session === session) {
      // A file gone since (evicted after its day) is no answer: the phone is told the upload is unknown.
      if (this.store.getMedia(done.answer.sha256)) {
        this.store.keepMedia(done.answer.sha256, this.now());
        json(response, done.status, done.answer);
        return;
      }
      this.store.deleteUploadAnswer(id);
    }
    const upload = this.ownUpload(session, id);
    if (upload.offset !== upload.size) {
      json(response, 409, stateOf(upload));
      return;
    }
    await this.holding(id, () => {}, async () => {
      const path = this.part(id);
      const { sha, head, size } = await hashFile(path);
      if (size !== upload.size) {
        this.dropUpload(id);
        throw new HttpError(400, "the upload's bytes are not all there; send the file again");
      }
      if (!sniffFile(upload.type, head)) {
        this.dropUpload(id);
        throw new HttpError(415, FILE_MISLABELLED);
      }
      const meta = this.store.getMedia(sha);
      if (meta) {
        let stored: FileType;
        try {
          stored = storedAs(upload.type, meta.type);
        } catch (error) {
          this.dropUpload(id);
          throw error;
        }
        const answer: UploadedFile = { sha256: sha, name: attachmentName(upload.name, stored), type: stored, size };
        this.store.keepMedia(sha, this.now());
        this.store.finishUpload(id, { session, status: 200, answer, at: this.now() });
        rmSync(path, { force: true });
        json(response, 200, answer);
        return;
      }
      // Kept for another try: the room may come back before the upload expires.
      if (size > this.room(id)) throw new HttpError(507, "no room for files: the board's own clips fill the store");
      // Linked, not moved: the part file stays until the answer is stored, so a finish cut short here (a throw, or the
      // process killed) is tried again from it rather than finding the row with no bytes. A file already under this
      // sha has the same bytes, since every file is renamed into place whole.
      try {
        linkSync(path, this.file(sha));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOSPC") throw new HttpError(507, "the media volume is full");
        if (code !== "EEXIST") throw error;
      }
      this.store.putMedia(sha, upload.type, size, this.now());
      const answer: UploadedFile = { sha256: sha, name: attachmentName(upload.name, upload.type), type: upload.type, size };
      this.store.finishUpload(id, { session, status: 201, answer, at: this.now() });
      rmSync(path, { force: true });
      this.evict(sha);
      json(response, 201, answer);
    });
  }

  async cancelUpload(response: ServerResponse, session: string, id: string): Promise<void> {
    this.ownUpload(session, id);
    for (let busy = this.writing.get(id); busy; busy = this.writing.get(id)) {
      busy.cut();
      await busy.done;
    }
    if (this.store.getUpload(id)) this.dropUpload(id);
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
  }

  /** Drops uploads not written for UPLOAD_EXPIRY_MS, rows whose part file is gone, part files with no row, and finish answers a day old. */
  sweepUploads(): void {
    const since = this.now() - UPLOAD_EXPIRY_MS;
    this.store.pruneUploadAnswers(since);
    const open = new Set<string>();
    for (const upload of this.store.uploads()) {
      if (this.writing.has(upload.id) || (upload.updatedAt >= since && existsSync(this.part(upload.id)))) open.add(upload.id);
      else this.dropUpload(upload.id);
    }
    for (const name of readdirSync(this.dir)) {
      if (name.startsWith(".part-") && !open.has(name.slice(".part-".length))) rmSync(join(this.dir, name), { force: true });
    }
  }

  /** The session's upload `id`; another session's is as unknown as one that never was. */
  private ownUpload(session: string, id: string): Upload {
    const upload = this.store.getUpload(id);
    if (!upload || upload.session !== session) throw new HttpError(404, "no such upload");
    return upload;
  }

  /** Reads a refused piece to its end and keeps none of it; one over `maxBytes`, or slow past the piece's deadline, is cut. */
  private async discard(request: IncomingMessage, maxBytes: number): Promise<void> {
    // A request already ended or dropped fires no more 'end' or 'close', so waiting on it would never settle.
    if (request.complete || request.destroyed) return;
    await this.watched(request, BODY_TIMEOUT_MS, (seen) =>
      new Promise<void>((resolve) => {
        let size = 0;
        request.on("data", (chunk: Buffer) => {
          seen(chunk);
          size += chunk.length;
          if (size > maxBytes) request.destroy();
        });
        request.once("end", () => resolve());
        request.once("close", () => resolve());
      }),
    );
  }

  private dropUpload(id: string): void {
    this.store.deleteUpload(id);
    rmSync(this.part(id), { force: true });
  }

  /** Runs `work` as the one request on upload `id`; the caller has waited out any other. */
  private async holding(id: string, cut: () => void, work: () => Promise<void>): Promise<void> {
    let release!: () => void;
    this.writing.set(id, { cut, done: new Promise<void>((resolve) => (release = resolve)) });
    try {
      await work();
    } finally {
      this.writing.delete(id);
      release();
    }
  }

  /**
   * Streams a piece into the part file from `start`, at most `maxBytes`, and syncs it to disk. On any failure the part
   * file is cut back to `start`, so it never holds bytes past the stored offset.
   */
  private async receivePiece(
    request: IncomingMessage,
    path: string,
    start: number,
    maxBytes: number,
    tooBig: string,
    seen: (chunk: Buffer) => void,
  ): Promise<{ size: number; head: Buffer }> {
    const out = createWriteStream(path, { flags: "r+", start });
    let writeError: Error | null = null;
    out.on("error", (error) => {
      writeError ??= error;
    });
    const drained = () =>
      new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          out.off("error", onError);
          resolve();
        };
        const onError = (error: Error) => {
          out.off("drain", onDrain);
          reject(error);
        };
        out.once("drain", onDrain);
        out.once("error", onError);
      });
    let size = 0;
    let head = Buffer.alloc(0);
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        if (writeError) throw writeError;
        const buffer = chunk as Buffer;
        size += buffer.length;
        if (size > maxBytes) throw new HttpError(413, tooBig);
        if (head.length < 16) head = Buffer.concat([head, buffer.subarray(0, 16 - head.length)]);
        seen(buffer);
        if (!out.write(buffer)) await drained();
      }
      if (writeError) throw writeError;
      await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
      if (writeError) throw writeError;
      const handle = await open(path, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      return { size, head };
    } catch (error) {
      request.pause();
      if (!out.closed) await new Promise<void>((resolve) => {
        out.once("close", resolve);
        out.destroy();
      });
      if (existsSync(path)) truncateSync(path, start);
      if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw new HttpError(507, "the media volume is full");
      throw error;
    }
  }

  /**
   * Drops files in CommandStore.mediaByAge's order (others least recently used, then Media's oldest sent) until the
   * total is under the cap, keeping what the board shows and recent uploads.
   */
  evict(keep: string): string[] {
    let total = this.store.mediaBytes();
    if (total <= this.capBytes) return [];
    const held = this.held(this.inUse());
    const dropped: string[] = [];
    for (const item of this.store.mediaByAge()) {
      if (total <= this.capBytes) break;
      if (item.sha === keep || held(item)) continue;
      rmSync(this.file(item.sha), { force: true });
      this.store.deleteMedia(item.sha);
      total -= item.size;
      dropped.push(item.sha);
    }
    return dropped;
  }

  /** Serves an image only; clips and sounds are a 404 here. */
  serveImage(request: IncomingMessage, response: ServerResponse, sha: string): void {
    this.file(sha);
    const meta = this.store.getMedia(sha);
    if (!meta || !(IMAGE_TYPES as readonly string[]).includes(meta.type)) throw new HttpError(404, "no such image");
    this.serve(request, response, sha);
  }

  /** Serves a video only, for the What's Cooking poster; images, sounds and documents are a 404 here. */
  serveVideo(request: IncomingMessage, response: ServerResponse, sha: string): void {
    this.file(sha);
    const meta = this.store.getMedia(sha);
    if (!meta || (meta.type !== "video/mp4" && meta.type !== "video/webm")) throw new HttpError(404, "no such video");
    this.serve(request, response, sha);
  }

  /** Serves an image or a document only; clips and sounds are a 404 here. */
  serveAttachment(request: IncomingMessage, response: ServerResponse, sha: string): void {
    this.file(sha);
    const meta = this.store.getMedia(sha);
    if (!meta || !((IMAGE_TYPES as readonly string[]).includes(meta.type) || isFileType(meta.type))) throw new HttpError(404, "no such attachment");
    this.serve(request, response, sha);
  }

  /**
   * Opens the file before answering, so an eviction racing the request is a 404,
   * and one that lands mid-stream cannot pull the file from under an open handle.
   * A document goes out under `name` (a card's or a link's name for it), sandboxed
   * and never sniffed, so a hostile one opened on its own runs no script against
   * the app; text of any kind goes out as plain text, never as a page.
   */
  serve(request: IncomingMessage, response: ServerResponse, sha: string, name = ""): void {
    const path = this.file(sha);
    const meta = this.store.getMedia(sha);
    if (!meta) throw new HttpError(404, "no such media");
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      throw new HttpError(404, "no such media");
    }
    let size: number;
    try {
      size = fstatSync(fd).size;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    this.store.touchMedia(sha, this.now());
    const headers = {
      "content-type": TEXT_TYPES.includes(meta.type as FileType) ? "text/plain; charset=utf-8" : meta.type,
      "accept-ranges": "bytes",
      "cache-control": "private, max-age=31536000, immutable",
      etag: `"${sha}"`,
      ...(isFileType(meta.type)
        ? {
            "content-disposition": fileDisposition(name, meta.type),
            // A video or sound file opened on its own tab plays in the browser's player, which loads it again as media
            // with the session cookie; a sandboxed page's opaque origin would send it without. Its type is one the
            // upload sniffed, never a page, and nosniff keeps it that way.
            "content-security-policy": isAvType(meta.type)
              ? "default-src 'none'; media-src 'self'; frame-ancestors 'none'"
              : "sandbox; default-src 'none'; frame-ancestors 'none'",
            "x-content-type-options": "nosniff",
          }
        : {}),
    };
    const range = parseRange(request.headers.range, size);
    if (range === "unsatisfiable") {
      closeSync(fd);
      response.writeHead(416, { ...headers, "content-range": `bytes */${size}`, "content-length": 0 });
      response.end();
      return;
    }
    if (!range) response.writeHead(200, { ...headers, "content-length": size });
    else
      response.writeHead(206, {
        ...headers,
        "content-range": `bytes ${range.start}-${range.end}/${size}`,
        "content-length": range.end - range.start + 1,
      });
    // A read error after the headers can only cut the response short; pipeline
    // destroys both ends and closes the file instead of throwing.
    const source = createReadStream(path, { fd, autoClose: true, ...(range ? { start: range.start, end: range.end } : {}) });
    pipeline(source, response, () => {});
  }
}
