import { afterEach, beforeEach, expect, it } from "vitest";
import { join } from "node:path";
import { OpsStore } from "../src/server/ops/store.js";
import type { Briefing } from "../src/shared/ops.js";
import { USAGE_IDS } from "../src/shared/usage-ids.js";
import { browser, startServer, type TestServer } from "./helpers.js";

// The past-briefing sheet is retired: Search no longer lists stored briefings and /api/briefing serves only
// the latest.
let server: TestServer;
const past: Briefing = {
  id: "2026-09-28-morning", slot: "morning", day: "2026-09-28",
  at: "2026-09-27T21:30:00.000Z", composedAt: "2026-09-27T21:31:00.000Z",
  since: "2026-09-27T08:00:00.000Z", headline: "Historical marker",
  items: [{ key: "needs", tone: "warn", title: "Historical needs", lines: ["First", "Second", "Third"] }],
  shippedSeen: [], seen: [], notes: [{ text: "Past note", at: "2026-09-27T22:00:00.000Z" }],
};
beforeEach(async () => {
  server = await startServer();
  const store = new OpsStore(join(server.webRoot, "..", "data"));
  store.addBriefing(past);
  store.addBriefing({ ...past, id: "2026-09-29-morning", day: "2026-09-29", composedAt: "2026-09-28T21:31:00.000Z", headline: "Latest marker" });
  store.close();
});
afterEach(async () => { await server.close(); });

it("search lists no stored briefing, and an id lookup gets the latest", async () => {
  const headers = browser(server.cookie());
  const search = await fetch(`${server.base}/api/ops/search?q=Historical`, { headers });
  const { results } = await search.json() as { results: { kind: string; key: string }[] };
  expect(results.filter((item) => item.kind === "briefing" || item.key.startsWith("briefing:"))).toEqual([]);
  const latest = await fetch(`${server.base}/api/briefing`, { headers });
  expect((await latest.json()).briefing.headline).toBe("Latest marker");
  const byId = await fetch(`${server.base}/api/briefing?id=${past.id}`, { headers });
  expect((await byId.json()).briefing.headline).toBe("Latest marker");
});

it("keeps the session requirement", async () => {
  const response = await fetch(`${server.base}/api/briefing`);
  expect(response.status).toBe(401);
});

it("keeps the retired ids, marked removed, so old usage rows still read", () => {
  for (const id of ["briefing.past", "search.hit.briefing"]) {
    expect(USAGE_IDS.find((entry) => entry.id === id)?.removed).toBe("2026-11-30");
  }
});
