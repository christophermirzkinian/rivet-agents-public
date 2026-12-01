import { fileTypeOf } from "../../src/shared/board.js";
import { RESUMABLE_FROM_BYTES, UPLOAD_PIECE_BYTES, type UploadedFile, type UploadState } from "../../src/shared/uploads.js";
import { ApiError, call, sendBytes, uploadFile, WRITE_TIMEOUT_MS } from "./api.js";

// A big file goes in pieces (a-18, src/shared/uploads.ts): when the phone loses its signal the upload waits, and
// carries on from the last piece the server holds once the signal is back, for as long as the page is open.

export type UploadPhase = "sending" | "waiting";

export interface UploadOptions {
  signal?: AbortSignal;
  onProgress?(sent: number, total: number): void;
  /** Sending, or waiting for a signal; `safe` is the bytes the server holds. */
  onState?(phase: UploadPhase, safe: number): void;
}

/** Text the server reads whole to check its encoding: always one POST /api/files, whatever its size. */
const WHOLE_TYPES = new Set<string>(["text/plain", "text/markdown", "text/csv", "application/json", "message/rfc822"]);

/** The longest wait between tries while there is no signal. */
export const MAX_BACKOFF_MS = 30_000;

/**
 * A dropped connection, a stalled answer or a server fault: worth trying again. Any other refusal is the answer, and so
 * is 507, the server out of room: trying again would only send the same bytes to be refused, so the owner is told.
 */
export const retryable = (error: unknown) => error instanceof ApiError && (error.status === 0 || (error.status >= 500 && error.status !== 507));

/**
 * The finish's deadline: the server hashes the whole file from disk before it answers, so half a minute plus a second
 * per 20 MB (2 GB: about 2 min 20 s). A finish tried again after it waits for the first and answers as it did.
 */
export const finishTimeoutMs = (bytes: number) => WRITE_TIMEOUT_MS + Math.ceil(bytes / 20_000_000) * 1000;

const aborted = () => new DOMException("The upload was cancelled.", "AbortError");

/**
 * Waits `ms`, or less: the signal coming back (`online`) or the app shown again tries at once. Cancel rejects it.
 */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("online", done);
      document.removeEventListener("visibilitychange", shown);
      signal?.removeEventListener("abort", stop);
      resolve();
    };
    const shown = () => document.visibilityState === "visible" && done();
    const stop = () => {
      done();
      reject(aborted());
    };
    const timer = setTimeout(done, ms);
    window.addEventListener("online", done);
    document.addEventListener("visibilitychange", shown);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Uploads `file`, in pieces when it is big, and answers as POST /api/files does. */
export async function uploadResumable(file: File, options: UploadOptions = {}): Promise<UploadedFile> {
  const { signal, onProgress, onState } = options;
  if (file.size <= RESUMABLE_FROM_BYTES || WHOLE_TYPES.has(fileTypeOf(file.name) ?? "")) return uploadFile(file, signal, onProgress);

  let phase: UploadPhase = "sending";
  let safe = 0;
  const into = (next: UploadPhase) => {
    if (phase === next) return;
    phase = next;
    onState?.(phase, safe);
  };
  /** Runs `step` until it answers, waiting 1, 2, 4… up to 30 s between tries; only Cancel or a refusal ends it. */
  const persist = async <T>(step: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const answer = await step();
        into("sending");
        return answer;
      } catch (error) {
        if (signal?.aborted) throw aborted();
        if (!retryable(error)) throw error;
        into("waiting");
        await pause(Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS), signal);
      }
    }
  };

  // The create goes without the signal: a Cancel while it is on its way still learns its id, to delete it.
  const start = await persist(() => call<UploadState>("POST", "/api/uploads", { name: file.name, size: file.size, lastModified: file.lastModified }));
  const path = `/api/uploads/${encodeURIComponent(start.id)}`;
  let finished = false;
  try {
    if (signal?.aborted) throw aborted();
    let offset = start.offset;
    safe = offset;
    onProgress?.(offset, file.size);
    // After a failed piece the server's own offset is read before the next: part of that piece may have landed.
    let lost = false;
    while (offset < file.size) {
      offset = await persist(async () => {
        if (lost) {
          const state = await call<UploadState>("GET", path, undefined, false, signal);
          lost = false;
          safe = state.offset;
          // Still waiting, the panel shows what the server says it holds now.
          onState?.(phase, safe);
          onProgress?.(state.offset, file.size);
          if (state.offset >= file.size) return state.offset;
          offset = state.offset;
        }
        const from = offset;
        let conflict: Promise<UploadState> | null = null;
        try {
          const state = await sendBytes<UploadState>(
            "PATCH",
            path,
            { "content-type": "application/octet-stream", "upload-offset": String(from) },
            file.slice(from, Math.min(from + UPLOAD_PIECE_BYTES, file.size)),
            signal,
            (sent) => onProgress?.(from + sent, file.size),
            (response) => {
              if (response.status === 409) conflict = response.clone().json() as Promise<UploadState>;
            },
          );
          return state.offset;
        } catch (error) {
          // The server holds a different offset (a piece that landed though its answer was lost): it is the one to go on from.
          if (error instanceof ApiError && error.status === 409 && conflict) return (await (conflict as Promise<UploadState>)).offset;
          if (retryable(error)) lost = true;
          throw error;
        }
      });
      safe = offset;
      onProgress?.(offset, file.size);
    }
    const stored = await persist(() => call<UploadedFile>("POST", `${path}/finish`, {}, false, signal, false, finishTimeoutMs(file.size)));
    finished = true;
    return stored;
  } catch (error) {
    // Cancel deletes the upload. One stopped by a refusal is kept for its Try again, and deleted when its tile is removed.
    const drop = () => void call("DELETE", path).catch(() => undefined);
    if (!finished && signal?.aborted) drop();
    else if (!finished) signal?.addEventListener("abort", drop, { once: true });
    throw error;
  }
}
