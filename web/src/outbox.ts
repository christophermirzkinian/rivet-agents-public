// Answers on their way to the server, kept in localStorage until the server
// confirms them, so a page closed mid-send can say so on the next load.

import type { Answer } from "./feed-logic.js";
import { holdsWrites } from "./held-writes.js";

export interface OutboxEntry extends Answer {
  clientId: string;
  title: string;
  /** Still in its undo window at sign-out: sent after the next sign-in rather than offered again. */
  parked?: boolean;
  confirm?: boolean;
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

// One key per entry, so adding or dropping one never rewrites another tab's
// entry.
const PREFIX = "rivet.outbox.";
/**
 * The single array the outbox used to be. It is read alongside the keys and
 * never written except to drop a forgotten entry, so it empties as recovery
 * clears each one; nothing copies it, which could resurrect or lose an entry
 * another tab changed meanwhile.
 */
const LEGACY_KEY = "rivet.outbox";
/** More than a board holds (200 cards), so Seen on a whole pile, parked at sign-out or sent at once, never drops one. */
export const MAX_ENTRIES = 250;

interface Stored {
  savedAt: number;
  entry: OutboxEntry;
}

function defaultStore(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function parse(raw: string | null): Stored | null {
  try {
    const parsed: unknown = JSON.parse(raw ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const { savedAt, entry } = parsed as Record<string, unknown>;
    return typeof savedAt === "number" && isEntry(entry) ? { savedAt, entry } : null;
  } catch {
    return null;
  }
}

function legacy(store: Store): OutboxEntry[] {
  try {
    const parsed: unknown = JSON.parse(store.getItem(LEGACY_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
  } catch {
    return [];
  }
}

function keyed(store: Store): Stored[] {
  // Downwards, so another tab removing a key mid-loop shifts one already read
  // into view again rather than skipping one.
  const keys = new Set<string>();
  for (let i = store.length - 1; i >= 0; i--) {
    const key = store.key(i);
    if (key?.startsWith(PREFIX)) keys.add(key);
  }
  const all: Stored[] = [];
  for (const key of keys) {
    const item = parse(store.getItem(key));
    if (item && key === PREFIX + item.entry.clientId) all.push(item);
  }
  return all.sort((a, b) => a.savedAt - b.savedAt);
}

/**
 * Entries the phone would not store (full or blocked), by store, newest last: held in memory instead, so recovery
 * within the page's life (a sign-in again after an answer parked at sign-out) still has them. A held entry is the
 * latest write of its clientId, so it stands over a stored copy; a stored write or forget of it drops it.
 */
const heldBy = new WeakMap<object, Map<string, OutboxEntry>>();
const NO_STORE = {};

function heldFor(store: Store | null): Map<string, OutboxEntry> {
  const key = store ?? NO_STORE;
  let held = heldBy.get(key);
  if (!held) heldBy.set(key, (held = new Map()));
  return held;
}

// Only a parked answer waits on the next sign-in alone; one that failed to send is back on top of its card, to answer again.
holdsWrites(() => [...heldFor(defaultStore()).values()].some((entry) => entry.parked));

export function readOutbox(store: Store | null = defaultStore()): OutboxEntry[] {
  const held = heldFor(store);
  try {
    if (!store) return [...held.values()];
    const entries = keyed(store).map((item) => item.entry).filter((entry) => !held.has(entry.clientId));
    const ids = new Set([...entries.map((entry) => entry.clientId), ...held.keys()]);
    return [...legacy(store).filter((entry) => !ids.has(entry.clientId)), ...entries, ...held.values()];
  } catch {
    return [...held.values()];
  }
}

export function remember(entry: OutboxEntry, store: Store | null = defaultStore()): void {
  const held = heldFor(store);
  try {
    if (!store) throw new Error("no storage");
    const newest = keyed(store).at(-1)?.savedAt ?? 0;
    store.setItem(PREFIX + entry.clientId, JSON.stringify({ savedAt: Math.max(Date.now(), newest + 1), entry }));
    held.delete(entry.clientId);
  } catch {
    // Storage full or blocked: the send itself still goes ahead, and the entry is held here until the page goes.
    held.delete(entry.clientId);
    held.set(entry.clientId, entry);
    for (const clientId of [...held.keys()].slice(0, Math.max(0, held.size - MAX_ENTRIES))) held.delete(clientId);
    return;
  }
  try {
    // Past the cap, drop the oldest, each only if no tab has saved it again since it was read.
    const all = keyed(store);
    for (const old of all.slice(0, Math.max(0, all.length - MAX_ENTRIES))) {
      const key = PREFIX + old.entry.clientId;
      if (parse(store.getItem(key))?.savedAt === old.savedAt) store.removeItem(key);
    }
  } catch {}
}

export function forget(clientId: string, store: Store | null = defaultStore()): void {
  heldFor(store).delete(clientId);
  try {
    if (!store) return;
    store.removeItem(PREFIX + clientId);
    const old = legacy(store);
    if (!old.some((entry) => entry.clientId === clientId)) return;
    const rest = old.filter((entry) => entry.clientId !== clientId);
    if (rest.length) store.setItem(LEGACY_KEY, JSON.stringify(rest));
    else store.removeItem(LEGACY_KEY);
  } catch {}
}

/** Entries the server does not have: no reply it holds carries the entry's clientId. */
export function unconfirmed(entries: readonly OutboxEntry[], landed: ReadonlySet<string>): OutboxEntry[] {
  return entries.filter((entry) => !landed.has(entry.clientId));
}

function isEntry(value: unknown): value is OutboxEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  const optional = (key: string, is: (field: unknown) => boolean) => entry[key] === undefined || is(entry[key]);
  const isString = (field: unknown) => typeof field === "string";
  // A photo's or file's sha256, as the board's schema holds it: recovery puts a photo's into a /media/ URL, which
  // a string that is not one (a lone surrogate) would make throw.
  const isSha = (field: unknown) => isString(field) && /^[0-9a-f]{64}$/.test(field as string);
  const isFile = (file: unknown) => !!file && typeof file === "object" && isSha((file as Record<string, unknown>).sha256) && isString((file as Record<string, unknown>).name);
  return (
    ["clientId", "itemId", "decision", "rev", "title"].every((key) => isString(entry[key])) &&
    ["choice", "text"].every((key) => optional(key, isString)) &&
    optional("image", isSha) &&
    optional("images", (images) => Array.isArray(images) && images.every(isSha)) &&
    optional("files", (files) => Array.isArray(files) && files.every(isFile)) &&
    ["parked", "confirm"].every((key) => optional(key, (field) => typeof field === "boolean"))
  );
}
