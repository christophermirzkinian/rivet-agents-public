// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpsResponse } from "../src/shared/ops.js";
import { opsData } from "../web/src/ops-data.js";
import { endSession } from "../web/src/session.js";
import { countedSchedules, holdStatusLine, releaseStatusLine } from "../web/src/views/status-line.js";

// Letting go of the status line and taking it again while its schedules read is out never lets that older
// read replace the newer one.
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const failing = [{ id: "scan", name: "Security scan", on: true, lastRun: { result: "failed", at: hoursAgo(1) }, runs: [1, 2].map((h) => ({ id: `scan-${h}`, at: hoursAgo(h), result: "failed" })) }];

let out: ((items: unknown[]) => void)[];
let held = 0;
const hold = () => { held++; holdStatusLine(); };
const release = () => { held--; releaseStatusLine(); };

beforeEach(() => {
  endSession();
  out = [];
  opsData.ops = {} as OpsResponse;
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) =>
    String(input) === "/api/schedules"
      ? new Promise<Response>((resolve) => out.push((items) => resolve(new Response(JSON.stringify({ at: null, stale: false, items }), { headers: { "content-type": "application/json" } }))))
      : new Promise<Response>(() => {}),
  ));
});
afterEach(() => {
  while (held > 0) release();
  opsData.ops = null;
  endSession();
  vi.unstubAllGlobals();
});

describe("the status line's schedules", () => {
  it("keeps the newer list when a read from before the line was let go lands last", async () => {
    hold();
    release();
    hold();
    expect(out).toHaveLength(2);
    out[1]!(failing);
    await flush();
    expect(countedSchedules()?.map((schedule) => schedule.id)).toEqual(["scan"]);
    out[0]!([]);
    await flush();
    expect(countedSchedules()?.map((schedule) => schedule.id)).toEqual(["scan"]);
  });

  it("still lands an older list when the newer read fails", async () => {
    hold();
    release();
    hold();
    out[1]!(null as never);
    await flush();
    out[0]!(failing);
    await flush();
    expect(countedSchedules()?.map((schedule) => schedule.id)).toEqual(["scan"]);
  });

  it("drops a read still out when the session ends", async () => {
    hold();
    endSession();
    out[0]!(failing);
    await flush();
    expect(countedSchedules()).toBeNull();
  });
});
