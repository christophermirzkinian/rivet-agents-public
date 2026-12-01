// Resumable uploads (a-18): a file the owner attaches goes in pieces, so a phone that loses its signal carries on from
// the last piece instead of starting again. The finished upload answers exactly as POST /api/files does.
//
//   POST   /api/uploads              {name, size, lastModified} -> 201 UploadState (200 when this session already has an
//                                     open upload of the same name, size and lastModified: it resumes from its offset)
//   PATCH  /api/uploads/:id          header `upload-offset: <n>`, body: the next piece (at most UPLOAD_PIECE_BYTES)
//                                     -> 200 UploadState; 409 UploadState when the offset is not the server's
//   GET    /api/uploads/:id          -> 200 UploadState
//   POST   /api/uploads/:id/finish   -> 201 (200 when the bytes were already stored) UploadedFile
//   DELETE /api/uploads/:id          -> 204
//
// Every route: same origin with `x-rivet: 1`, and the session that opened the upload (another session's id is 404).

import type { FileRef, FileType } from "./board.js";

/** One piece: small enough that no single request is long, big enough that a 2 GB file is 256 requests. */
export const UPLOAD_PIECE_BYTES = 8 * 1024 * 1024;
/** Files at or under this go as one POST /api/files, as before; bigger ones go in pieces. */
export const RESUMABLE_FROM_BYTES = 25 * 1024 * 1024;
/** Open uploads one session may hold; another drops the least recently written idle one, or is refused 429 while every one has a piece arriving. */
export const MAX_OPEN_UPLOADS = 2;
/** An open upload not written for this long is dropped with its part file. */
export const UPLOAD_EXPIRY_MS = 24 * 60 * 60 * 1000;

export interface UploadStart {
  name: string;
  size: number;
  lastModified: number;
}

export interface UploadState {
  id: string;
  offset: number;
  size: number;
}

export type UploadedFile = FileRef & { type: FileType; size: number };
