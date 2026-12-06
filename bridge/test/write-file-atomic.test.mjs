import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("atomic writer replaces UTF-8 content, preserves mode, and leaves no temporary file", async (t) => {
  const { writeFileAtomic } = await import("../lib/write-file-atomic.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-write-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, "old", { mode: 0o640 });
  const mask = process.umask(0o077);
  try {
    writeFileAtomic(file, "new café\n");
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    writeFileAtomic(path.join(dir, "new.json"), "new");
    assert.equal(fs.statSync(path.join(dir, "new.json")).mode & 0o777, 0o600);
  } finally {
    process.umask(mask);
  }
  assert.equal(fs.readFileSync(file, "utf8"), "new café\n");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["new.json", "state.json"]);
});

test("atomic writer keeps the old content and cleans up after a partial write fails", async (t) => {
  const { writeFileAtomic } = await import("../lib/write-file-atomic.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-write-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, "old\n");
  const write = fs.writeFileSync;
  const failure = new Error("partial write failed");
  t.mock.method(fs, "writeFileSync", (fd) => {
    assert.equal(typeof fd, "number");
    write(fd, "{");
    throw failure;
  });
  assert.throws(() => writeFileAtomic(file, "replacement"), (error) => error === failure);
  assert.equal(fs.readFileSync(file, "utf8"), "old\n");
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
});

test("atomic writer keeps the old content and cleans up when rename fails", async (t) => {
  const { writeFileAtomic } = await import("../lib/write-file-atomic.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-write-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, "old");
  const failure = new Error("rename failed");
  t.mock.method(fs, "renameSync", () => { throw failure; });
  assert.throws(() => writeFileAtomic(file, "new"), (error) => error === failure);
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
});

test("atomic writer replaces a hard or symbolic link at the target, leaving the linked file untouched", async (t) => {
  const { writeFileAtomic } = await import("../lib/write-file-atomic.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-write-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holds = path.join(dir, "holds.json");
  fs.writeFileSync(holds, '[{"pr":1}]\n', { mode: 0o644 });
  const mask = process.umask(0o022);
  try {
    for (const [name, plant] of /** @type {const} */ ([["hard.json", fs.linkSync], ["sym.json", fs.symlinkSync]])) {
      const file = path.join(dir, name);
      plant(holds, file);
      writeFileAtomic(file, "[]", { mode: 0o600 });
      assert.equal(fs.readFileSync(holds, "utf8"), '[{"pr":1}]\n', `${name}: the linked file keeps its content`);
      assert.ok(fs.lstatSync(file).isFile(), `${name}: the target is a plain file of its own`);
      assert.equal(fs.readFileSync(file, "utf8"), "[]");
    }
    // A symlink is not a file whose mode is kept: the new file gets the asked mode, not the linked file's.
    assert.equal(fs.statSync(path.join(dir, "sym.json")).mode & 0o777, 0o600);
    writeFileAtomic(path.join(dir, "fresh.json"), "x", { mode: 0o600 });
    assert.equal(fs.statSync(path.join(dir, "fresh.json")).mode & 0o777, 0o600);
    // An asked mode wins over a wider existing file's, as the old fresh-temp writers' did.
    const wide = path.join(dir, "wide.json");
    fs.writeFileSync(wide, "old", { mode: 0o644 });
    writeFileAtomic(wide, "new", { mode: 0o600 });
    assert.equal(fs.statSync(wide).mode & 0o777, 0o600);
  } finally {
    process.umask(mask);
  }
  assert.equal(fs.statSync(holds).mode & 0o777, 0o644);
});

test("atomic writer fails rather than writing through a file already at its temp name", async (t) => {
  const { writeFileAtomic } = await import("../lib/write-file-atomic.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-write-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const stop = path.join(dir, "STOP");
  fs.writeFileSync(stop, "alarm\n");
  const open = fs.openSync;
  // Plant a link at whatever temp name the writer picks, just before it opens it.
  t.mock.method(fs, "openSync", (/** @type {string} */ name, /** @type {string} */ flags, /** @type {number} */ mode) => {
    fs.linkSync(stop, name);
    return open(name, flags, mode);
  });
  assert.throws(() => writeFileAtomic(file, "settings"), { code: "EEXIST" });
  assert.equal(fs.readFileSync(stop, "utf8"), "alarm\n");
  assert.equal(fs.existsSync(file), false);
});
