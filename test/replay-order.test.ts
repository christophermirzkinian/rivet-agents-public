import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CommandStore } from "../src/server/commandstore.js";
import { Store } from "../src/server/store.js";

/** The replay queues an attach sends again go in written order, so a wall clock stepped back never puts a newer row first. */
describe("replay queues after the wall clock steps back", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("replays card answers in the order they were given", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = new Store(mkdtempSync(join(tmpdir(), "rivet-replay-")));
    const item = { id: "x", title: "Card x", kind: "question" as const };
    vi.setSystemTime(new Date("2026-12-13T10:00:00.000Z"));
    const first = store.addReply({ clientId: "client-a", itemId: "x", itemTitle: "Card x", decision: "approve", rev: "0123456789abcdef", item });
    vi.setSystemTime(new Date("2026-12-13T09:59:00.000Z"));
    const second = store.addReply({ clientId: "client-b", itemId: "x", itemTitle: "Card x", decision: "reject", rev: "0123456789abcdef", item });
    expect(second.at < first.at).toBe(true);
    expect(store.undeliveredReplies().map((reply) => reply.id)).toEqual([first.id, second.id]);
    store.close();
  });

  it("replays queued issue writes in the order they were made", () => {
    const commands = new CommandStore(mkdtempSync(join(tmpdir(), "rivet-replay-")));
    const label = commands.addAction({ id: "w1", clientId: "c1", kind: "issue", request: { repo: "example-org/example-repo", issue: 7, op: "label" }, at: "2026-12-13T10:00:00.000Z" });
    const close = commands.addAction({ id: "w2", clientId: "c2", kind: "issue", request: { repo: "example-org/example-repo", issue: 7, op: "close", text: "Closed" }, at: "2026-12-13T09:59:00.000Z" });
    expect(commands.queuedIssueWrites().map((entry) => entry.id)).toEqual([label.entry.id, close.entry.id]);
    commands.close();
  });
});
