import { randomUUID } from "node:crypto";
import fs from "node:fs";

/**
 * Replace a file only after its complete contents reach disk. The temp file has a unique name and is opened with
 * O_EXCL ("wx"), so a file or link already at that name fails the write rather than being written through, and the
 * rename swaps the directory entry: a link planted at `file` itself is replaced, never written through.
 * With `mode`, every write leaves the file at that mode less umask, as a fresh file would be. Without it, an existing
 * plain file keeps its permission bits (never setuid, setgid or sticky), and anything else gets 0o666 less umask.
 * @param {string} file @param {string | Uint8Array} text @param {{ mode?: number }} [opts]
 */
export function writeFileAtomic(file, text, { mode: asked } = {}) {
  let mode;
  if (asked === undefined) {
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile()) mode = stat.mode & 0o777;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const newMode = asked ?? 0o666;
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  let fd;
  let created = false;
  try {
    fd = fs.openSync(temp, "wx", mode ?? newMode);
    created = true;
    // open applies umask; an existing target keeps its permissions exactly.
    if (mode !== undefined) fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    if (created) {
      try { fs.unlinkSync(temp); } catch {}
    }
    throw error;
  }
}
